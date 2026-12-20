import { decrypt } from '../src/crypto/ecies';
import { decodeAlarmName, encodeAlarmName } from '../src/session/autofillDeadDropAlarm';
import { matchesOrigin, matchesRpId } from '../src/session/entryMatching';
import { tryFetchDeadDrop } from '../src/session/deadDropPolling';
import type { VaultEntry } from '../src/session/sessionState';
import { isExpired } from '../src/session/sessionState';
import { clearSession, loadSession, saveSession } from '../src/storage/sessionStore';
import { bytesToBase64, hexToBytes } from '../src/util/bytes';
import {
  AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE,
  AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE,
  AUTOFILL_MANUAL_FETCH_MESSAGE,
  AUTOFILL_START_DEAD_DROP_POLL_MESSAGE,
  AUTOFILL_SWEEP_MESSAGE,
  GET_MATCHING_ENTRIES_MESSAGE,
  VAULT_EDIT_START_DEAD_DROP_PUBLISH_MESSAGE,
  WEBAUTHN_FIND_PASSKEY_MESSAGE,
  WEBAUTHN_SIGN_ASSERTION_MESSAGE,
} from '../src/autofill/messages';
import { fetchMobileBlobAt, sweepMobileForBlob } from '../src/autofill/lanPull';
import { signAssertion } from '../src/webauthn';
import { addPendingEdit } from '../src/vaultEdit/pendingEdits';
import { handleEnqueueMessage, type EnqueueMessage } from '../src/vaultEdit/contentProposal';
import { publishDeadDrop } from '../src/vaultEdit/deadDropPublish';
import { base64ToBytes } from '../src/util/bytes';

// Único job do service worker: garantir que a sessão some do
// `chrome.storage.session` quando o TTL expira, mesmo que a popup nunca
// tenha sido reaberta pra checar `expiresAt` sozinha (belt-and-suspenders —
// a popup também checa expiração toda vez que renderiza).
export const SESSION_EXPIRY_ALARM = 'truthid-vault-session-expiry';

// 13.9, fatia 2b: polling do dead-drop roda aqui, não na popup — a popup
// fecha ao perder foco (troca de aba, clique fora), e a propagação de IPNS
// pode levar até ~1-2min. `chrome.alarms` sobrevive à popup fechada e à
// suspensão do service worker (ao contrário de `setInterval`/variável de
// módulo comum). Período mínimo prático de alarmes em produção é ~1min —
// dado que a própria propagação de IPNS já opera nessa escala de tempo,
// isso não é uma limitação real.
export const DEAD_DROP_POLL_ALARM = 'truthid-dead-drop-poll';
export const START_DEAD_DROP_POLL_MESSAGE = 'truthid-start-dead-drop-poll';
export const DEAD_DROP_RESOLVED_MESSAGE = 'truthid-dead-drop-resolved';

// Lê a sessão atual do storage (sempre a verdade corrente — só existe 1
// sessão por vez; criar uma sessão nova substitui a anterior, "cancelando"
// o polling dela sem lógica extra) e tenta resolver o dead-drop 1 vez. Não
// lança: erro de rede ou nome ainda não propagado tentam de novo no próximo
// alarme.
async function pollDeadDropOnce(): Promise<void> {
  const session = await loadSession();
  if (!session || session.status === 'received' || isExpired(session)) {
    chrome.alarms.clear(DEAD_DROP_POLL_ALARM);
    return;
  }

  const blob = await tryFetchDeadDrop(session.sessionId);
  if (!blob) return;

  try {
    const priv = hexToBytes(session.ephemeralPrivateKeyHex);
    const plaintext = await decrypt(blob, priv);
    const entries = JSON.parse(new TextDecoder().decode(plaintext)) as VaultEntry[];

    await saveSession({ ...session, status: 'received', entries });
    chrome.alarms.clear(DEAD_DROP_POLL_ALARM);
    // Best-effort: só pra popup atualizar ao vivo se estiver aberta. Não é
    // necessário pra correção — `init()` na popup já mostra `entries` do
    // storage se `status === 'received'` na próxima vez que abrir.
    void chrome.runtime.sendMessage({ type: DEAD_DROP_RESOLVED_MESSAGE }).catch(() => {});
  } catch {
    // Blob achado mas não decifrou (ex: veio de outra sessão por engano,
    // corrupção) — não trava o alarme, tenta de novo no próximo tick.
  }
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
async function pollAutofillDeadDropOnce(alarmName: string): Promise<void> {
  const decoded = decodeAlarmName(alarmName);
  if (!decoded) return;
  const { sessionId, expiresAtMs } = decoded;

  if (Date.now() > expiresAtMs) {
    chrome.alarms.clear(alarmName);
    return;
  }

  const blob = await tryFetchDeadDrop(sessionId);
  if (!blob) return;

  chrome.alarms.clear(alarmName);
  void chrome.runtime
    .sendMessage({
      type: AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE,
      sessionId,
      blob: bytesToBase64(blob),
    })
    .catch(() => {});
}

export default defineBackground(() => {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SESSION_EXPIRY_ALARM) {
      void clearSession();
      return;
    }
    if (alarm.name === DEAD_DROP_POLL_ALARM) {
      void pollDeadDropOnce();
      return;
    }
    if (decodeAlarmName(alarm.name)) {
      void pollAutofillDeadDropOnce(alarm.name);
    }
  });

  chrome.runtime.onMessage.addListener((message: { type?: string } | undefined) => {
    if (message?.type !== START_DEAD_DROP_POLL_MESSAGE) return;
    chrome.alarms.create(DEAD_DROP_POLL_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
    void pollDeadDropOnce();
  });

  // Único canal request/response do projeto até agora (o resto das
  // mensagens é fire-and-forget) — o content script de autofill pergunta
  // quais entradas do vault batem com o hostname da página atual. Só o
  // background lê `chrome.storage.session`; o content script nunca acessa
  // o storage diretamente.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; hostname?: string } | undefined, _sender, sendResponse) => {
      if (message?.type !== GET_MATCHING_ENTRIES_MESSAGE) return;
      void (async () => {
        const session = await loadSession();
        const entries = (session?.entries ?? []).filter((entry: VaultEntry) =>
          matchesOrigin(entry, message.hostname ?? ''),
        );
        sendResponse({ entries });
      })();
      return true; // mantém o canal aberto pro sendResponse assíncrono
    },
  );

  // Login com passkey (Sessão 132) — mesmo padrão do canal acima, em 2
  // passos de propósito (ver comentário em messages.ts): achar sem assinar
  // primeiro, deixa o bridge isolated-world decidir se mostra o prompt de
  // confirmação antes de gastar uma assinatura de verdade.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; hostname?: string } | undefined, _sender, sendResponse) => {
      if (message?.type !== WEBAUTHN_FIND_PASSKEY_MESSAGE) return;
      void (async () => {
        const session = await loadSession();
        const matches = (session?.entries ?? [])
          .filter((entry) => entry.passkey && matchesRpId(entry.passkey.rp_id, message.hostname ?? ''))
          .map((entry) => ({ entryId: entry.id, rpId: entry.passkey!.rp_id, site: entry.site }));
        sendResponse({ matches });
      })();
      return true;
    },
  );

  chrome.runtime.onMessage.addListener(
    (
      message:
        | { type?: string; entryId?: string; challenge?: number[]; origin?: string }
        | undefined,
      _sender,
      sendResponse,
    ) => {
      if (message?.type !== WEBAUTHN_SIGN_ASSERTION_MESSAGE) return;
      void (async () => {
        const session = await loadSession();
        const entries = session?.entries ?? [];
        const index = entries.findIndex((entry) => entry.id === message.entryId);
        const passkey = index >= 0 ? entries[index].passkey : undefined;
        if (!session || !passkey || !message.challenge || !message.origin) {
          sendResponse({ ok: false, error: 'not-found' });
          return;
        }

        const assertion = signAssertion({
          privateKeyHex: passkey.private_key_hex,
          rpId: passkey.rp_id,
          signCount: passkey.sign_count,
          challenge: Uint8Array.from(message.challenge),
          origin: message.origin,
        });

        // Incrementa só a cópia em memória da sessão (chrome.storage.session)
        // — a extensão nunca escreve de volta no Vault sincronizado (sem
        // autoridade de escrita), mesma limitação que o "Testar assinatura"
        // do Desktop já aceita (também não persiste o signCount novo).
        entries[index] = { ...entries[index], passkey: { ...passkey, sign_count: assertion.newSignCount } };
        await saveSession({ ...session, entries });

        sendResponse({
          ok: true,
          credentialIdB64: passkey.credential_id_b64,
          userHandleB64: passkey.user_handle_b64,
          authenticatorData: Array.from(assertion.authenticatorData),
          clientDataJSON: assertion.clientDataJSON,
          signatureDer: Array.from(assertion.signatureDer),
        });
      })();
      return true;
    },
  );

  // Enfileira uma proposta de credencial nova (Sessão 134/135) — fire-and-
  // forget, sem sendResponse. Precisa passar pelo background porque
  // `chrome.storage.session` não é acessível direto de um content script no
  // Brave (achado real da Sessão 135); mesmo motivo do canal
  // GET_MATCHING_ENTRIES_MESSAGE acima.
  chrome.runtime.onMessage.addListener(
    (message: EnqueueMessage | undefined, sender) => {
      handleEnqueueMessage(message, undefined, addPendingEdit);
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
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; sessionId?: string; bodyBase64?: string } | undefined) => {
      if (
        message?.type !== VAULT_EDIT_START_DEAD_DROP_PUBLISH_MESSAGE ||
        !message.sessionId ||
        !message.bodyBase64
      )
        return;
      void publishDeadDrop(message.sessionId, base64ToBytes(message.bodyBase64));
    },
  );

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
      message: { type?: string; host?: string; sessionId?: string } | undefined,
      _sender,
      sendResponse,
    ) => {
      if (
        message?.type !== AUTOFILL_MANUAL_FETCH_MESSAGE ||
        !message.host ||
        !message.sessionId
      )
        return;
      void fetchMobileBlobAt(message.host, message.sessionId).then((blob) =>
        sendResponse({ blob }),
      );
      return true;
    },
  );

  // Fase 15.4, fatia 2 (dead-drop) — fire-and-forget, sem sendResponse: quem
  // chamou (`deadDropPull.ts`) já está escutando `AUTOFILL_DEAD_DROP_
  // RESOLVED_MESSAGE` via `chrome.runtime.onMessage` separadamente. Cria só
  // o alarme; `pollAutofillDeadDropOnce` (acima) faz o resto a cada tick.
  chrome.runtime.onMessage.addListener(
    (message: { type?: string; sessionId?: string; expiresAt?: number } | undefined) => {
      if (
        message?.type !== AUTOFILL_START_DEAD_DROP_POLL_MESSAGE ||
        !message.sessionId ||
        !message.expiresAt
      )
        return;
      chrome.alarms.create(encodeAlarmName(message.sessionId, message.expiresAt), {
        delayInMinutes: 1,
        periodInMinutes: 1,
      });
    },
  );
});
