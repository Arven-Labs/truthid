import {
  handleSignAssertion,
  type PasskeySender,
  type SignAssertionMessage,
  type SignAssertionResult,
} from '../webauthnRequest';
import type { SessionState } from './sessionState';

export interface SignAssertionSessionDeps {
  loadActiveSession: () => Promise<SessionState | null>;
  saveSession: (state: SessionState) => Promise<void>;
}

export type SignAssertionSession = (
  message: SignAssertionMessage | undefined,
  sender: PasskeySender | undefined,
) => Promise<SignAssertionResult>;

export function createSignAssertionSession(deps: SignAssertionSessionDeps): SignAssertionSession {
  return async (message, sender) => {
    const session = await deps.loadActiveSession();
    if (!session) return { ok: false, error: 'not-found' };
    const { response, updatedEntries } = handleSignAssertion(message, sender, session.entries ?? []);
    if (updatedEntries) await deps.saveSession({ ...session, entries: updatedEntries });
    return response;
  };
}
