// P132 (Sessão 332): helpers puros do canal `__truthid_webauthn__` para o
// `create()` de passkey. O MAIN world pede ao bridge (`requestCreatePasskey`) e
// o bridge repassa ao background pelo canal de runtime (`relayCreateRequest`),
// que é quem gera e grava a chave; ao `window` só volta a credencial pública.
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import { isWellFormedString } from './session/passkeyValidation';
import { MAX_PROPOSAL_BYTES } from './vaultEdit/queueLimits';
import {
  MAX_REQUEST_ID_LENGTH,
  MAX_RP_ID_LENGTH,
  parseCreateChallenge,
  publicCredentialFields,
} from './webauthnCreateProtocol';

export const WEBAUTHN_CHANNEL = '__truthid_webauthn__';
/** Hipótese, não medida (a gravação leva milissegundos); o background desiste de começar antes (`ENQUEUE_DEADLINE_MS`). */
export const CREATE_CONFIRMATION_TIMEOUT_MS = 5000;

export interface MessageEventLike {
  source: unknown;
  data: unknown;
}

export interface WindowLike {
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface CreateRequestParams {
  rpId?: unknown;
  userName?: unknown;
  challenge: unknown;
}

export interface RequestCreateOptions {
  requestId: string;
  targetOrigin: string;
  timeoutMs: number;
}

export interface PublicCredential {
  credentialIdB64: string;
  clientDataJSON: string;
  attestationObject: Uint8Array;
}

/**
 * MAIN -> bridge: posta `{ action:'create', rpId, userName, challenge }` e espera a
 * resposta correlata (mesma janela/canal/action/requestId) até `timeoutMs`. Nunca
 * rejeita: recusa, resposta malformada, `postMessage` que lança (origem opaca "null",
 * campo não clonável) ou prazo resolvem `null` e o MAIN cai no `create` nativo.
 */
export function requestCreatePasskey(
  win: WindowLike,
  params: CreateRequestParams,
  options: RequestCreateOptions,
): Promise<PublicCredential | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;

    function finish(credential: PublicCredential | null): void {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        win.removeEventListener('message', onMessage);
      } catch {
        // Listener já removido; nada a limpar.
      }
      resolve(credential);
    }

    function onMessage(event: MessageEventLike): void {
      if (event.source !== win) return;
      const data = event.data;
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
      const record = data as Record<string, unknown>;
      if (
        record.channel !== WEBAUTHN_CHANNEL ||
        record.direction !== 'response' ||
        record.action !== 'create' ||
        record.requestId !== options.requestId
      ) {
        return;
      }
      if (record.result !== 'created') {
        finish(null);
        return;
      }
      const fields = publicCredentialFields(record);
      if (fields === null) {
        finish(null);
        return;
      }
      finish({
        credentialIdB64: fields.credentialIdB64,
        clientDataJSON: fields.clientDataJSON,
        attestationObject: Uint8Array.from(fields.attestationObject),
      });
    }

    try {
      win.addEventListener('message', onMessage);
      timer = setTimeout(() => finish(null), options.timeoutMs);
      win.postMessage(
        {
          channel: WEBAUTHN_CHANNEL,
          direction: 'request',
          action: 'create',
          requestId: options.requestId,
          rpId: params.rpId,
          userName: params.userName,
          challenge: params.challenge,
        },
        options.targetOrigin,
      );
    } catch {
      finish(null);
    }
  });
}

export interface RelayCreateDeps {
  send: (message: Record<string, unknown>) => Promise<unknown>;
  post: (response: Record<string, unknown>) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * bridge -> background -> MAIN. Só aceita pedido `action:'create'` com `requestId`
 * válido; pré-filtra tipos e tetos (rpId/userName/challenge) antes de copiar para a
 * mensagem de runtime (o background revalida como autoridade). O `challenge` vai em
 * `number[]` porque `chrome.runtime.sendMessage` serializa como JSON no Chrome. A
 * resposta ao MAIN leva só os campos públicos whitelisted, nunca a chave privada.
 */
export async function relayCreateRequest(data: unknown, deps: RelayCreateDeps): Promise<void> {
  if (!isRecord(data)) return;
  if (data.channel !== WEBAUTHN_CHANNEL || data.direction !== 'request' || data.action !== 'create') return;
  const requestId = data.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return;
  }

  const post = (body: Record<string, unknown>): void => {
    try {
      deps.post({
        channel: WEBAUTHN_CHANNEL,
        direction: 'response',
        action: 'create',
        requestId,
        ...body,
      });
    } catch {
      // Sem janela para responder: o MAIN cai no prazo e usa o `create` nativo.
    }
  };
  const refused = (): void => post({ result: 'refused' });

  const rpId = data.rpId;
  if (rpId !== undefined && (typeof rpId !== 'string' || rpId.length === 0 || rpId.length > MAX_RP_ID_LENGTH)) {
    refused();
    return;
  }
  const userName = data.userName;
  if (
    userName !== undefined &&
    (typeof userName !== 'string' || userName.length > MAX_PROPOSAL_BYTES || !isWellFormedString(userName))
  ) {
    refused();
    return;
  }
  const challenge = parseCreateChallenge(data.challenge);
  if (challenge === null) {
    refused();
    return;
  }

  const message: Record<string, unknown> = {
    type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
    challenge,
  };
  if (rpId !== undefined) message.rpId = rpId;
  if (userName !== undefined) message.userName = userName;

  let response: unknown;
  try {
    // `async () => ...` transforma exceção síncrona do `send` em rejeição tratada.
    response = await (async () => deps.send(message))();
  } catch {
    refused();
    return;
  }
  if (!isRecord(response) || response.ok !== true) {
    refused();
    return;
  }
  const fields = publicCredentialFields(response);
  if (fields === null) {
    refused();
    return;
  }
  post({
    result: 'created',
    credentialIdB64: fields.credentialIdB64,
    clientDataJSON: fields.clientDataJSON,
    attestationObject: fields.attestationObject,
  });
}
