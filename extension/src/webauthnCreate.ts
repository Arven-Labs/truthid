// P132 (Sessão 332): helpers puros do canal `__truthid_webauthn__` para o
// `create()` de passkey. O MAIN world pede ao bridge (`requestCreatePasskey`) e
// o bridge repassa ao background pelo canal de runtime (`relayCreateRequest`),
// que é quem gera e grava a chave; ao `window` só volta a credencial pública.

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

export function requestCreatePasskey(
  _win: WindowLike,
  _params: CreateRequestParams,
  _options: RequestCreateOptions,
): Promise<PublicCredential | null> {
  void _win;
  void _params;
  void _options;
  return Promise.resolve(null);
}

export interface RelayCreateDeps {
  send: (message: Record<string, unknown>) => Promise<unknown>;
  post: (response: Record<string, unknown>) => void;
}

export async function relayCreateRequest(_data: unknown, _deps: RelayCreateDeps): Promise<void> {
  void _data;
  void _deps;
  void WEBAUTHN_CHANNEL;
  void CREATE_CONFIRMATION_TIMEOUT_MS;
}
