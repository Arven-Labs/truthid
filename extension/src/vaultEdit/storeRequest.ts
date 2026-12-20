import { VAULT_EDIT_CHANNEL } from './bridgeRelay';

// ESQUELETO (P128 b, Sessão 297): comportamento ANTIGO (não pergunta nada, nunca
// espera confirmação), para a rodada vermelha cair por asserção.
export interface MessageEventLike {
  source: unknown;
  data: unknown;
}

export interface WindowLike {
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface StoreRequestOptions {
  requestId: string;
  targetOrigin: string;
  timeoutMs: number;
}

export function requestStore(
  _win: WindowLike,
  _proposal: Record<string, unknown>,
  _options: StoreRequestOptions,
): Promise<boolean> {
  void VAULT_EDIT_CHANNEL;
  return Promise.resolve(true);
}
