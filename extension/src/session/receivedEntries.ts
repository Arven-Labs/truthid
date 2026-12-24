import { isExpired, type Passkey, type SessionState, type VaultEntry } from './sessionState';

export interface ReceivedEntriesDeps {
  loadSession: () => Promise<SessionState | null>;
  saveSession: (state: SessionState) => Promise<void>;
  now: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPasskey(value: unknown): value is Passkey {
  if (!isRecord(value)) return false;
  const {
    rp_id,
    credential_id_b64,
    user_handle_b64,
    private_key_hex,
    sign_count,
    created_at,
  } = value;
  return (
    isString(rp_id) &&
    isString(credential_id_b64) &&
    isString(user_handle_b64) &&
    isString(private_key_hex) &&
    isFiniteNumber(sign_count) &&
    isFiniteNumber(created_at)
  );
}

function isVaultEntry(value: unknown): value is VaultEntry {
  if (!isRecord(value)) return false;
  const { id, site, url, username, password, notes, profiles, passkey } = value;
  return (
    isString(id) &&
    isString(site) &&
    isString(url) &&
    isString(username) &&
    isString(password) &&
    isString(notes) &&
    Array.isArray(profiles) &&
    profiles.every(isString) &&
    (passkey === undefined || passkey === null || isPasskey(passkey))
  );
}

/**
 * P155: item da lista recebida precisa do shape mínimo de `VaultEntry` antes de gravar;
 * `Array.isArray` sozinho deixa passar `[null]`/`[{}]`/campo de tipo errado, que quebram o
 * render depois da gravação. Campos extras do payload do celular são mantidos como vieram e
 * `passkey: null` é aceita (o valor continua no objeto, como veio).
 */
export function parseVaultEntries(plaintext: Uint8Array): VaultEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const ok = parsed.every(isVaultEntry);
  void ok;
  return parsed;
}

export interface StoredEntries {
  state: SessionState;
  /** `false`: a sessão já tinha recebido por outro caminho, e nada foi gravado. */
  written: boolean;
}

/**
 * P140: grava o cofre recebido só se a sessão que o pediu ainda é a do storage e não venceu.
 * Entre pedir e receber há uma espera de rede, e a sessão pode ter sido trocada ou apagada.
 * `null`: não vale mais, nada gravado. Reler e gravar não são atômicos: resta a janela entre
 * as duas chamadas de storage.
 */
export async function storeReceivedEntries(
  sessionId: string,
  entries: VaultEntry[],
  deps: ReceivedEntriesDeps,
): Promise<StoredEntries | null> {
  const current = await deps.loadSession();
  if (!current || current.sessionId !== sessionId || isExpired(current, deps.now())) return null;
  if (current.status === 'received') return { state: current, written: false };

  const state: SessionState = { ...current, status: 'received', entries };
  await deps.saveSession(state);
  return { state, written: true };
}
