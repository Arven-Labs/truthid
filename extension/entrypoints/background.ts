import { pollVaultDeadDropOnce as pollVaultDeadDropTick } from '../src/session/vaultDeadDropTick';
import { isAutofillDeadDropAlarmName } from '../src/session/autofillDeadDropAlarm';
import {
  respondAutofillCredential,
  respondMatchingEntries,
} from '../src/autofill/matchingEntries';
import {
  handleStartVaultDeadDropPoll,
  START_DEAD_DROP_POLL_MESSAGE,
  tryFetchDeadDrop,
} from '../src/session/deadDropPolling';
import {
  expireStoredSession,
  loadActiveSession,
  loadSession,
  saveSession,
} from '../src/storage/sessionStore';
import {
  AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE,
  AUTOFILL_MANUAL_FETCH_MESSAGE,
  AUTOFILL_SWEEP_MESSAGE,
  GET_AUTOFILL_CREDENTIAL_MESSAGE,
  GET_MATCHING_ENTRIES_MESSAGE,
  WEBAUTHN_CREATE_PASSKEY_MESSAGE,
  WEBAUTHN_FIND_PASSKEY_MESSAGE,
  WEBAUTHN_SIGN_ASSERTION_MESSAGE,
} from '../src/autofill/messages';
import { handleStartDeadDropPoll } from '../src/autofill/deadDropStart';
import { pollAutofillDeadDropOnce as pollAutofillDeadDropTick } from '../src/autofill/deadDropTick';
import {
  handleManualFetch,
  respondAutofillBlob,
  sweepMobileForBlob,
} from '../src/autofill/lanPull';
import {
  respondCreatePasskey,
  respondFindPasskey,
  type FindPasskeyMessage,
  type SignAssertionMessage,
} from '../src/webauthnRequest';
import type { CreatePasskeyMessage } from '../src/webauthnCreateProtocol';
import { createSignAssertionSession, respondSignAssertion } from '../src/session/signAssertionSession';
import { respondOnce } from '../src/util/respondOnce';
import { addPendingEdit } from '../src/vaultEdit/pendingEdits';
import { onEnqueueMessage, type EnqueueMessage } from '../src/vaultEdit/contentProposal';
import { createInFlightGate, MAX_IN_FLIGHT, MAX_IN_FLIGHT_PER_TAB } from '../src/vaultEdit/queueLimits';
import {
  handleStartDeadDropPublish,
  publishDeadDrop,
  type StartDeadDropPublishMessage,
} from '../src/vaultEdit/deadDropPublish';
import { restrictLocalStorageAccess } from '../src/vaultEdit/pinningProviderConfig';

// Único job do service worker: garantir que a sessão some do
// `chrome.storage.session` quando o TTL expira, mesmo que a popup nunca
// tenha sido reaberta pra checar `expiresAt` sozinha (belt-and-suspenders —
// a popup também checa o prazo ao abrir, e os leitores do cofre aqui usam
// `loadActiveSession`, que recusa sessão vencida mas não a apaga).
export const SESSION_EXPIRY_ALARM = 'truthid-vault-session-expiry';

// 13.9, fatia 2b: polling do dead-drop roda aqui, não na popup — a popup
// fecha ao perder foco (troca de aba, clique fora), e a propagação de IPNS
// pode levar até ~1-2min. `chrome.alarms` sobrevive à popup fechada e à
// suspensão do service worker (ao contrário de `setInterval`/variável de
// módulo comum). Período mínimo prático de alarmes em produção é ~1min —
// dado que a própria propagação de IPNS já opera nessa escala de tempo,
// isso não é uma limitação real.
export const DEAD_DROP_POLL_ALARM = 'truthid-dead-drop-poll';
export { START_DEAD_DROP_POLL_MESSAGE };
export const DEAD_DROP_RESOLVED_MESSAGE = 'truthid-dead-drop-resolved';

// Lê a sessão atual do storage (só existe 1 por vez) e tenta resolver o
// dead-drop 1 vez; a sessão pode mudar durante a busca, e o miolo
// (`vaultDeadDropTick.ts`) a relê antes de gravar. Erro de rede ou nome ainda
// não propagado tentam de novo no próximo alarme.
function pollDeadDropOnce(): Promise<void> {
  return pollVaultDeadDropTick({
    loadSession,
    saveSession,
    fetchDeadDrop: tryFetchDeadDrop,
    clearAlarm: () => void chrome.alarms.clear(DEAD_DROP_POLL_ALARM),
    // Best-effort: só pra popup atualizar ao vivo se estiver aberta. Não é
    // necessário pra correção — `init()` na popup já mostra `entries` do
    // storage se `status === 'received'` na próxima vez que abrir.
    notifyResolved: () =>
      void chrome.runtime.sendMessage({ type: DEAD_DROP_RESOLVED_MESSAGE }).catch(() => {}),
    now: Date.now,
  });
}

// Fase 15.4, fatia 2 (dead-drop do autofill) — irmão de `pollDeadDropOnce`,
// mas sem sessão nenhuma em storage: `sessionId`/`expiresAtMs` vêm
// decodificados do próprio nome do alarme (`autofillDeadDropAlarm.ts`), já
// que pode haver várias sessões de autofill pendentes ao mesmo tempo
// (endereço e cartão no mesmo checkout, várias abas) — o padrão de "1 sessão
// só" de `pollDeadDropOnce` não serve aqui. Quem decifra é o content script
// que pediu o polling (a chave privada efêmera vive só no closure dele,
// nunca chega no background) — esta função só entrega o blob cru em base64,
// mesmo formato que o caminho LAN já entrega pro `handleBlob` dos overlays.
// P138: a entrega vai por `tabs.sendMessage` à aba que pediu (o `tabId` está no nome do alarme);
// `runtime.sendMessage` não alcança content scripts. Miolo em `autofill/deadDropTick.ts`.
function pollAutofillDeadDropOnce(alarmName: string): Promise<void> {
  return pollAutofillDeadDropTick(alarmName, {
    fetchDeadDrop: tryFetchDeadDrop,
    clearAlarm: (name) => void chrome.alarms.clear(name),
    sendToTab: (tabId, message) => chrome.tabs.sendMessage(tabId, message),
    now: Date.now,
  });
}

// P146: ler-assinar-gravar a sessão fica numa fila do service worker (`signAssertionSession.ts`),
// que relê e só grava se a sessão ainda é a mesma e não venceu (a janela entre a 2ª leitura e a
// gravação continua; ver o docstring do módulo).
const signWithSession = createSignAssertionSession({ loadActiveSession, saveSession });

export default defineBackground(() => {
  void restrictLocalStorageAccess(chrome.storage.local);

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SESSION_EXPIRY_ALARM) {
      void expireStoredSession((when) => chrome.alarms.create(SESSION_EXPIRY_ALARM, { when }));
      return;
    }
    if (alarm.name === DEAD_DROP_POLL_ALARM) {
      void pollDeadDropOnce();
      return;
    }
    if (isAutofillDeadDropAlarmName(alarm.name)) {
      void pollAutofillDeadDropOnce(alarm.name);
    }
  });

  chrome.runtime.onMessage.addListener((message: { type?: string } | undefined, sender) => {
    // P137: só uma página da própria extensão (o popup) faz a busca começar.
    handleStartVaultDeadDropPoll(message, sender.url, chrome.runtime.getURL(''), () => {
      chrome.alarms.create(DEAD_DROP_POLL_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
      void pollDeadDropOnce();
    });
  });

  // Único canal request/response do projeto até agora (o resto das
  // mensagens é fire-and-forget) — o content script de autofill pergunta
  // quais entradas do vault batem com o hostname da página atual. Só o
  // background lê `chrome.storage.session`; o content script nunca acessa
  // o storage diretamente.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string } | undefined, sender, sendResponse) => {
      if (message?.type !== GET_MATCHING_ENTRIES_MESSAGE) return;
      // P130, P133 (b) e P149: a resposta ao content script traz só id, site, url e username
      // (`AutofillEntry`); senha, passkey, notas e perfis ficam no background.
      // P157: falha da leitura vira `{ entries: [] }` uma vez (respondMatchingEntries).
      return respondMatchingEntries(loadActiveSession, sender, sendResponse);
    },
  );

  // P149: a senha sai uma por vez, a pedido, com o prazo e a origem conferidos de novo. O
  // background não tem como saber se houve clique: um renderer comprometido pode pedir, na
  // sessão viva, cada `id` que recebeu na lista.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; id?: unknown } | undefined, sender, sendResponse) => {
      if (message?.type !== GET_AUTOFILL_CREDENTIAL_MESSAGE) return;
      // P157: falha da leitura vira `{ credential: null }` uma vez, sem responder de novo
      // se a porta fechou (`respondAutofillCredential`).
      return respondAutofillCredential(loadActiveSession, sender, message, sendResponse);
    },
  );

  // Login com passkey (Sessão 132) — mesmo padrão do canal acima, em 2
  // passos de propósito (ver comentário em messages.ts): achar sem assinar
  // primeiro, deixa o bridge isolated-world decidir se mostra o prompt de
  // confirmação antes de gastar uma assinatura de verdade.
  chrome.runtime.onMessage.addListener(
    (message: ({ type?: string } & FindPasskeyMessage) | undefined, sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_FIND_PASSKEY_MESSAGE) return;
      // P127: a aba vem do `sender.url`; o `hostname` do corpo (da página) só filtra dentro dela.
      // P157: falha da leitura vira `{ matches: [] }` uma vez (respondFindPasskey).
      return respondFindPasskey(loadActiveSession, message, sender, sendResponse);
    },
  );

  chrome.runtime.onMessage.addListener(
    (message: ({ type?: string } & SignAssertionMessage) | undefined, sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_SIGN_ASSERTION_MESSAGE) return;
      // P127: a origem e o gate de host saem do `sender.url`; `origin` do corpo é ignorado.
      // P146: a fila do módulo serializa os pedidos e relê a sessão antes de gravar o `sign_count`.
      // P156: `respondSignAssertion` responde `not-found` se o sign rejeitar (nunca fica mudo).
      return respondSignAssertion(signWithSession, message, sender, sendResponse);
    },
  );

  // Enfileira uma proposta de credencial nova (Sessão 134/135). Precisa passar
  // pelo background porque `chrome.storage.session` não é acessível direto de um
  // content script no Brave (achado real da Sessão 135); mesmo motivo do canal
  // GET_MATCHING_ENTRIES_MESSAGE acima. P128 b (Sessão 297): responde `{ stored }`
  // depois de a gravação terminar; só responde a mensagens deste tipo, para não
  // tomar a vez dos outros handlers (a 1ª resposta ganha). Desde o P132 (Sessão 332)
  // este canal atende a captura de senha (`newCredentialCapture`, content script);
  // o `create()` de passkey usa `WEBAUTHN_CREATE_PASSKEY_MESSAGE` abaixo.
  const enqueueGate = createInFlightGate({ max: MAX_IN_FLIGHT, maxPerKey: MAX_IN_FLIGHT_PER_TAB });
  chrome.runtime.onMessage.addListener(
    (message: EnqueueMessage | undefined, sender, sendResponse) =>
      onEnqueueMessage(message, sender, sendResponse, addPendingEdit, enqueueGate),
  );

  // P132 (Sessão 332): `navigator.credentials.create()` pedido pelo MAIN world via
  // bridge. O background valida pelo `sender.url`, gera a passkey, enfileira a proposta
  // (mesmo `enqueueGate` e `addPendingEdit`) e responde só a credencial pública; sem
  // chave privada no MAIN/bridge. P157: falha vira `{ ok: false }` uma vez só.
  chrome.runtime.onMessage.addListener(
    (message: ({ type?: string } & CreatePasskeyMessage) | undefined, sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_CREATE_PASSKEY_MESSAGE) return;
      return respondCreatePasskey(message, sender, sendResponse, addPendingEdit, enqueueGate);
    },
  );

  // Achado do /code-review (Sessão 140): o publish do dead-drop cross-network
  // do vault-edit (`deadDropPublish.ts`, sequência de ~4 fetches levando até
  // ~60-90s) rodava dentro do script da popup (`mobileDelivery.ts`) — a
  // popup fecha assim que o usuário olha pro celular pra escanear o QR, a
  // ação normal deste fluxo, abortando o publish no meio quase sempre.
  // Rodar aqui em vez disso sobrevive à popup fechada: os `fetch()`
  // sequenciais de `publishDeadDrop` mantêm o service worker vivo enquanto
  // estão em voo, mesma garantia que já vale pro resto dos canais fire-and-
  // forget deste arquivo. Fire-and-forget de propósito — `publishDeadDrop`
  // já é best-effort internamente (falha vira `null`, nunca lança).
  chrome.runtime.onMessage.addListener((message: StartDeadDropPublishMessage | undefined, sender) => {
    // P139: só uma página da própria extensão (o popup) manda publicar no Kubo do usuário.
    handleStartDeadDropPublish(message, sender.url, chrome.runtime.getURL(''), (sessionId, content) => {
      void publishDeadDrop(sessionId, content);
    });
  });

  // Fase 15.4 (autofill de endereço/cartão — canal genérico, reusado por
  // ambos desde a fatia 2) — `chrome.permissions`/`chrome.system.*` não são
  // acessíveis direto de um content script, mesmo motivo do
  // `chrome.storage.session` (canal VAULT_EDIT_ENQUEUE_MESSAGE acima).
  // Checa se `http://*/*` já foi concedido e, se não, tenta pedir —
  // `chrome.permissions.request()` exige gesto do usuário, e não há garantia
  // de que um clique no ícone in-page (content script → background) preserve
  // esse gesto até aqui; se vier `false`, a overlay mostra uma mensagem
  // pedindo pra abrir o ícone da extensão uma vez (fluxo de concessão que já
  // funciona hoje) em vez de tentar um truque de propagação de gesto não
  // validado.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string } | undefined, _sender, sendResponse) => {
      if (message?.type !== AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE) return;
      // P157: recusa, falha ou porta fechada respondem `{ granted: false }` uma vez só.
      return respondOnce<{ granted: boolean }>(
        async () => {
          const alreadyGranted = await chrome.permissions.contains({ origins: ['http://*/*'] });
          if (alreadyGranted) return { granted: true };
          const granted = await chrome.permissions.request({ origins: ['http://*/*'] });
          return { granted };
        },
        { granted: false },
        sendResponse,
      );
    },
  );

  // Varredura automática de LAN (porta 48050-48054, RemoteSignerLanServer
  // genérico do Mobile) — na prática, um no-op gracioso na maioria dos
  // navegadores hoje (chrome.system.network não é declarado no manifest, ver
  // wxt.config.ts), mas mantido por paridade/future-proofing; o fallback de
  // IP manual (canal abaixo) é o caminho que realmente funciona.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; sessionId?: string } | undefined, _sender, sendResponse) => {
      if (message?.type !== AUTOFILL_SWEEP_MESSAGE) return;
      const sessionId = message.sessionId;
      if (!sessionId) return;
      // P157: falha da varredura vira `{ blob: null }` uma vez (respondAutofillBlob).
      return respondAutofillBlob(() => sweepMobileForBlob(sessionId), sendResponse);
    },
  );

  chrome.runtime.onMessage.addListener(
    (
      message: { type?: string; host?: unknown; sessionId?: unknown } | undefined,
      _sender,
      sendResponse,
    ) => {
      if (message?.type !== AUTOFILL_MANUAL_FETCH_MESSAGE) return;
      // P134: `host` e `sessionId` vêm do corpo (da página, com renderer comprometido); só
      // IPv4 de rede local e `sessionId` hex de 32 viram GET. O resto responde `{ blob: null }`.
      // P157: falha do fetch manual vira `{ blob: null }` uma vez (respondAutofillBlob).
      return respondAutofillBlob(() => handleManualFetch(message), sendResponse);
    },
  );

  // Fase 15.4, fatia 2 (dead-drop) — fire-and-forget, sem sendResponse: quem
  // chamou (`deadDropPull.ts`) já está escutando `AUTOFILL_DEAD_DROP_
  // RESOLVED_MESSAGE` via `chrome.runtime.onMessage` separadamente. Cria só
  // o alarme; `pollAutofillDeadDropOnce` (acima) faz o resto a cada tick.
  chrome.runtime.onMessage.addListener(
    (
      message: { type?: unknown; sessionId?: unknown; expiresAt?: unknown } | undefined,
      sender,
    ) => {
      // P135: `sessionId` e `expiresAt` vêm do corpo (da página, com renderer comprometido);
      // só `sessionId` hex de 32 e `expiresAt` dentro do TTL do QR viram alarme.
      handleStartDeadDropPoll(
        message,
        sender.tab?.id,
        (name) => chrome.alarms.create(name, { delayInMinutes: 1, periodInMinutes: 1 }),
        Date.now(),
      );
    },
  );
});
