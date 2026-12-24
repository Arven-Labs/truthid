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
 * Depois de assinar, relê a sessão e só grava se ainda é a mesma e não venceu: um `clearSession`,
 * uma sessão nova ou o vencimento até a 2ª leitura fazem o pedido ser recusado sem gravar. Reler
 * e gravar não são atômicos: entre a 2ª leitura e a gravação continua a janela em que a popup
 * (outro contexto, que não passa por esta fila) apaga ou troca a sessão, ou o alarme a remove
 * vencida — a gravação do background ainda pode desfazer isso (P140/P151 têm o mesmo limite).
 * A recusa por sessão vencida, apagada ou trocada reusa `not-found`, o mesmo erro de sessão
 * ausente ou entrada que não pertence à aba. Depois de `received`, hoje `entries` só muda por
 * esta fila: a transição para `received` (`storeReceivedEntries`) grava `entries` sob o mesmo
 * `sessionId`, mas é o que popula a sessão para assinar, e depois disso não grava mais
 * (`receivedEntries.ts:28`); se outro escritor editar `entries` sob a mesma sessão, o
 * `updatedEntries` derivado da 1ª leitura a sobrescreve. A fila só vive no service worker (um por
 * vez); falha de storage rejeita o pedido e libera o próximo (o listener do background o
 * converte em `not-found` via `respondSignAssertion`; P156); uma promise de storage que nunca
 * assente trava os pedidos seguintes.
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

// P156: listener do background. Uma resposta só e nenhuma rejeição solta: o erro do
// `sendResponse` (porta fechada/contexto invalidado) é descartado sem chamar de novo; a
// rejeição do sign (storage, escalar etc.) e o lançamento síncrono viram `not-found`, o
// mesmo erro de recusa.
export function respondSignAssertion(
  sign: SignAssertionSession,
  message: SignAssertionMessage | undefined,
  sender: PasskeySender | undefined,
  sendResponse: (response: SignAssertionResult) => void,
): true {
  const respond = (response: SignAssertionResult) => {
    try {
      sendResponse(response);
    } catch {
      // Sem a quem responder; não propaga rejeição nem chama `respond` uma 2ª vez.
    }
  };
  try {
    void sign(message, sender).then(respond, () => respond(refused()));
  } catch {
    respond(refused());
  }
  return true;
}
