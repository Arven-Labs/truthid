import { isValidPasskey } from './passkeyValidation';
import { isExpired, type SessionState, type VaultEntry } from './sessionState';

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
    (passkey === undefined || passkey === null || isValidPasskey(passkey))
  );
}

/**
 * P155: item da lista recebida precisa do shape mínimo de `VaultEntry` antes de gravar;
 * `Array.isArray` sozinho deixa passar `[null]`/`[{}]`/campo de tipo errado, que quebram o
 * render depois da gravação. Campos extras do payload do celular são mantidos como vieram e
 * `passkey: null` é aceita (o valor continua no objeto, como veio).
 * P156: a passkey também passa pela regra de conteúdo (`isValidPasskey`: IDs base64url que
 * decodificam, `private_key_hex` de 64 hex, `sign_count` u32 e `created_at` na faixa).
 */
export function parseVaultEntries(plaintext: Uint8Array): VaultEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.every(isVaultEntry)) return null;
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
