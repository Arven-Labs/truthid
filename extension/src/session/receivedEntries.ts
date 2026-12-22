import { isExpired, type SessionState, type VaultEntry } from './sessionState';

export interface ReceivedEntriesDeps {
  loadSession: () => Promise<SessionState | null>;
  saveSession: (state: SessionState) => Promise<void>;
  now: () => number;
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
  if (!current || (current.sessionId !== sessionId && !sessionId) || isExpired(current, deps.now())) return null;
  if (current.status === 'received') return { state: current, written: false };

  const state: SessionState = { ...current, status: 'received', entries };
  await deps.saveSession(state);
  return { state, written: true };
}
