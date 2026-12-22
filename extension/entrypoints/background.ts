import { pollVaultDeadDropOnce as pollVaultDeadDropTick } from '../src/session/vaultDeadDropTick';
import { isAutofillDeadDropAlarmName } from '../src/session/autofillDeadDropAlarm';
import {
  handleGetAutofillCredential,
  handleGetMatchingEntries,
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
  WEBAUTHN_FIND_PASSKEY_MESSAGE,
  WEBAUTHN_SIGN_ASSERTION_MESSAGE,
} from '../src/autofill/messages';
import { handleStartDeadDropPoll } from '../src/autofill/deadDropStart';
import { pollAutofillDeadDropOnce as pollAutofillDeadDropTick } from '../src/autofill/deadDropTick';
import { handleManualFetch, sweepMobileForBlob } from '../src/autofill/lanPull';
import {
  handleFindPasskey,
  handleSignAssertion,
  type FindPasskeyMessage,
  type SignAssertionMessage,
} from '../src/webauthnRequest';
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
      void (async () => {
        const session = await loadActiveSession();
        // P130, P133 (b) e P149: a resposta ao content script traz só id, site, url e username
        // (`AutofillEntry`); senha, passkey, notas e perfis ficam aqui.
        // P133: o host vem do `sender.url`; o `hostname` do corpo (da página) não vale.
        sendResponse({ entries: handleGetMatchingEntries(sender, session?.entries ?? []) });
      })();
      return true; // mantém o canal aberto pro sendResponse assíncrono
    },
  );

  // P149: a senha sai uma por vez, a pedido, com o prazo e a origem conferidos de novo. O
  // background não tem como saber se houve clique: um renderer comprometido pode pedir, na
  // sessão viva, cada `id` que recebeu na lista.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; id?: unknown } | undefined, sender, sendResponse) => {
      if (message?.type !== GET_AUTOFILL_CREDENTIAL_MESSAGE) return;
      void (async () => {
        try {
          const session = await loadActiveSession();
          sendResponse({
            credential: handleGetAutofillCredential(sender, message, session?.entries ?? []),
          });
        } catch {
          sendResponse({ credential: null }); // sem isto a página fica sem resposta e sem aviso
        }
      })();
      return true;
    },
  );

  // Login com passkey (Sessão 132) — mesmo padrão do canal acima, em 2
  // passos de propósito (ver comentário em messages.ts): achar sem assinar
  // primeiro, deixa o bridge isolated-world decidir se mostra o prompt de
  // confirmação antes de gastar uma assinatura de verdade.
  chrome.runtime.onMessage.addListener(
    (message: ({ type?: string } & FindPasskeyMessage) | undefined, sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_FIND_PASSKEY_MESSAGE) return;
      void (async () => {
        const session = await loadActiveSession();
        // P127: a aba vem do `sender.url`; o `hostname` do corpo (da página) só filtra dentro dela.
        sendResponse(handleFindPasskey(message, sender, session?.entries ?? []));
      })();
      return true;
    },
  );

  chrome.runtime.onMessage.addListener(
    (message: ({ type?: string } & SignAssertionMessage) | undefined, sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_SIGN_ASSERTION_MESSAGE) return;
      void (async () => {
        const session = await loadActiveSession();
        if (!session) {
          sendResponse({ ok: false, error: 'not-found' });
          return;
        }
        // P127: a origem e o gate de host saem do `sender.url`; `origin` do corpo é ignorado.
        const { response, updatedEntries } = handleSignAssertion(message, sender, session.entries ?? []);
        // Incrementa só a cópia em memória da sessão (chrome.storage.session)
        // — a extensão nunca escreve de volta no Vault sincronizado (sem
        // autoridade de escrita), mesma limitação que o "Testar assinatura"
        // do Desktop já aceita (também não persiste o signCount novo).
        if (updatedEntries) await saveSession({ ...session, entries: updatedEntries });
        sendResponse(response);
      })();
      return true;
    },
  );

  // Enfileira uma proposta de credencial nova (Sessão 134/135). Precisa passar
  // pelo background porque `chrome.storage.session` não é acessível direto de um
  // content script no Brave (achado real da Sessão 135); mesmo motivo do canal
  // GET_MATCHING_ENTRIES_MESSAGE acima. P128 b (Sessão 297): responde
  // `{ stored }` depois de a gravação terminar (o interceptor de passkey só entrega a
  // credencial ao site com `stored: true`); só responde a mensagens deste tipo,
  // para não tomar a vez dos outros handlers (a 1ª resposta ganha).
  const enqueueGate = createInFlightGate({ max: MAX_IN_FLIGHT, maxPerKey: MAX_IN_FLIGHT_PER_TAB });
  chrome.runtime.onMessage.addListener(
    (message: EnqueueMessage | undefined, sender, sendResponse) =>
      onEnqueueMessage(message, sender, sendResponse, addPendingEdit, enqueueGate),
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
      void (async () => {
        try {
          const alreadyGranted = await chrome.permissions.contains({ origins: ['http://*/*'] });
          if (alreadyGranted) {
            sendResponse({ granted: true });
            return;
          }
          const granted = await chrome.permissions.request({ origins: ['http://*/*'] });
          sendResponse({ granted });
        } catch {
          sendResponse({ granted: false });
        }
      })();
      return true;
    },
  );

  // Varredura automática de LAN (porta 48050-48054, RemoteSignerLanServer
  // genérico do Mobile) — na prática, um no-op gracioso na maioria dos
  // navegadores hoje (chrome.system.network não é declarado no manifest, ver
  // wxt.config.ts), mas mantido por paridade/future-proofing; o fallback de
  // IP manual (canal abaixo) é o caminho que realmente funciona.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; sessionId?: string } | undefined, _sender, sendResponse) => {
      if (message?.type !== AUTOFILL_SWEEP_MESSAGE || !message.sessionId) return;
      void sweepMobileForBlob(message.sessionId).then((blob) => sendResponse({ blob }));
      return true;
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
      void handleManualFetch(message).then((blob) => sendResponse({ blob }));
      return true;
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
