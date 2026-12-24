// P132 (Sessão 332): helpers puros do canal `__truthid_webauthn__` para o
// `create()` de passkey, lado MAIN world: pede ao bridge e recebe só a
// credencial pública. Sem `chrome` e sem crypto de curva (o relay do bridge
// mora em `webauthnBridgeRelay.ts`, fora do bundle do MAIN).
import { WEBAUTHN_CHANNEL, publicCredentialFields } from './webauthnCreateProtocol';

export { WEBAUTHN_CHANNEL };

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
