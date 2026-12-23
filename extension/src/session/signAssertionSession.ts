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

function refused(): SignAssertionResult {
  return { ok: false, error: 'not-found' };
}

/**
 * P146: assinatura de passkey com a sessão do cofre. O listener do background pode receber
 * dois pedidos ao mesmo tempo (duas abas, ou a página chamando `get()` em paralelo): cada um
 * lê a sessão, assina e grava o `sign_count` novo. A fila faz o segundo pedido ler o que o
 * primeiro gravou; sem ela os dois partem do mesmo retrato e o último a gravar apaga o
 * incremento do outro (as duas asserções sairiam com o mesmo `sign_count`).
 *
 * Depois de assinar, relê a sessão: um `clearSession`, uma sessão nova ou o vencimento no meio
 * da janela não são desfeitos, nem a sessão antiga é gravada por cima da nova. A releitura e a
 * gravação não são atômicas: a popup grava `chrome.storage.session` por outro contexto e não
 * passa por esta fila. A fila só vive no service worker (um por vez).
 *
 * A gravação é só da cópia em memória da sessão (`chrome.storage.session`), nunca do Vault
 * sincronizado: a extensão não tem autoridade de escrita sobre ele (mesma limitação do "Testar
 * assinatura" do Desktop, que também não persiste o `signCount` novo).
 */
export function createSignAssertionSession(deps: SignAssertionSessionDeps): SignAssertionSession {
  let tail: Promise<void> = Promise.resolve();

  async function sign(
    message: SignAssertionMessage | undefined,
    sender: PasskeySender | undefined,
  ): Promise<SignAssertionResult> {
    const session = await deps.loadActiveSession();
    if (!session) return refused();
    const { response, updatedEntries } = handleSignAssertion(message, sender, session.entries ?? []);
    if (!updatedEntries) return response;

    const current = await deps.loadActiveSession();
    if (!current || current.sessionId !== session.sessionId) return refused();
    await deps.saveSession({ ...current, entries: updatedEntries });
    return response;
  }

  return (message, sender) => {
    const result = tail.then(() => sign(message, sender));
    // A fila segue depois de uma falha: o pedido que falhou recebe a rejeição, o próximo roda.
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
