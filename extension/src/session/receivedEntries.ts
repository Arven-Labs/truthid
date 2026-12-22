import type { SessionState, VaultEntry } from './sessionState';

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

export async function storeReceivedEntries(
  sessionId: string,
  entries: VaultEntry[],
  deps: ReceivedEntriesDeps,
): Promise<StoredEntries | null> {
  const state: SessionState = { ...(await deps.loadSession())!, sessionId, status: 'received', entries };
  await deps.saveSession(state);
  return { state, written: true };
}
