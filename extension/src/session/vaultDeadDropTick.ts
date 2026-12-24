import { decrypt } from '../crypto/ecies';
import { hexToBytes } from '../util/bytes';
import { parseVaultEntries, storeReceivedEntries } from './receivedEntries';
import { isExpired, type SessionState } from './sessionState';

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
    const entries = parseVaultEntries(plaintext);
    // P155: JSON não-lista ou item malformado não grava; o alarme fica para o próximo tick.
    if (!entries) return;

    // P140: se a sessão é outra, sumiu, venceu ou já recebeu, não grava. O alarme fica: ele
    // é um só, e pode ser o da sessão nova; se sobrar, o próximo tick o limpa.
    const stored = await storeReceivedEntries(session.sessionId, entries, deps);
    if (!stored?.written) return;

    deps.clearAlarm();
    deps.notifyResolved();
  } catch {
    // Blob achado mas não decifrou (ex: veio de outra sessão por engano,
    // corrupção) — não trava o alarme, tenta de novo no próximo tick.
  }
}
