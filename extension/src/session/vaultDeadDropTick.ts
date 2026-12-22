import { decrypt } from '../crypto/ecies';
import { hexToBytes } from '../util/bytes';
import { isExpired, type SessionState, type VaultEntry } from './sessionState';

export interface VaultDeadDropTickDeps {
  loadSession: () => Promise<SessionState | null>;
  saveSession: (state: SessionState) => Promise<void>;
  fetchDeadDrop: (sessionId: string) => Promise<Uint8Array | null>;
  clearAlarm: () => void;
  notifyResolved: () => void;
  now: () => number;
}

/** Miolo de `pollDeadDropOnce` (`entrypoints/background.ts`), fora do `chrome` para ser testável. */
export async function pollVaultDeadDropOnce(deps: VaultDeadDropTickDeps): Promise<void> {
  const session = await deps.loadSession();
  if (!session || session.status === 'received' || isExpired(session, deps.now())) {
    deps.clearAlarm();
    return;
  }

  const blob = await deps.fetchDeadDrop(session.sessionId);
  if (!blob) return;

  try {
    const priv = hexToBytes(session.ephemeralPrivateKeyHex);
    const plaintext = await decrypt(blob, priv);
    const entries = JSON.parse(new TextDecoder().decode(plaintext)) as VaultEntry[];

    // P140: a busca e a decifragem demoram, e o storage pode ter mudado. Se a sessão é
    // outra, sumiu, venceu ou já recebeu, não grava. O alarme fica: ele é um só, e pode ser
    // o da sessão nova; se sobrar, o próximo tick o limpa. Reler e gravar não são atômicos:
    // resta a janela entre as duas chamadas de storage.
    const current = await deps.loadSession();
    if (
      !current ||
      current.sessionId !== session.sessionId ||
      current.status === 'received' ||
      isExpired(current, deps.now())
    ) {
      return;
    }

    await deps.saveSession({ ...current, status: 'received', entries });
    deps.clearAlarm();
    deps.notifyResolved();
  } catch {
    // Blob achado mas não decifrou (ex: veio de outra sessão por engano,
    // corrupção) — não trava o alarme, tenta de novo no próximo tick.
  }
}
