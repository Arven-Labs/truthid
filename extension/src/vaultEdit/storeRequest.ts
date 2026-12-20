import { VAULT_EDIT_CHANNEL } from './bridgeRelay';

// MAIN world: pergunta ao bridge se a proposta ficou gravada na fila (P128 b,
// Sessão 297). Resolve `true` só com uma resposta `stored: true` do canal, com o
// mesmo `requestId`, vinda da própria janela; qualquer outra coisa (`stored` que não
// é exatamente `true`, erro, prazo) resolve `false` e o interceptor usa o `create`
// nativo.
//
// O pedido volta ao próprio ouvinte como eco (`postMessage` na mesma janela): por
// isso o filtro exige `direction === 'response'`, além de canal e `requestId`.
//
// A página pode forjar a resposta (o `requestId` está no pedido que ela vê). Um
// `stored: true` forjado entrega ao site uma passkey que o cofre pode não ter (ela
// só prejudica a pessoa naquele site); um `false` só leva ao `create` nativo. Quem
// forja já lê a chave privada desse mesmo pedido (qualquer script da página, inclusive
// de terceiros: vazamento anterior, P132 no PENDING).
//
// Módulo sem `chrome`; o `win` entra por parâmetro (testável com uma janela falsa).
export interface MessageEventLike {
  source: unknown;
  data: unknown;
}

export interface WindowLike {
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

// Prazo do MAIN world para o background confirmar que a proposta foi gravada:
// HIPÓTESE, não medida (a gravação leva milissegundos). O background desiste de
// COMEÇAR a gravar antes (`ENQUEUE_DEADLINE_MS`, em `contentProposal.ts`, menor que
// este), para reduzir a chance de gravar uma proposta cuja passkey o site já não vai
// receber; não é uma garantia (os dois relógios começam em pontos diferentes).
export const STORE_CONFIRMATION_TIMEOUT_MS = 5000;

export interface StoreRequestOptions {
  requestId: string;
  targetOrigin: string;
  timeoutMs: number;
}

export function requestStore(
  win: WindowLike,
  proposal: Record<string, unknown>,
  options: StoreRequestOptions,
): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    function finish(stored: boolean): void {
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      resolve(stored);
    }

    function onMessage(event: MessageEventLike): void {
      if (event.source === undefined) return;
      if (typeof event.data !== 'object' || event.data === null) return;
      const data = event.data as Record<string, unknown>;
      if (
        data.channel !== VAULT_EDIT_CHANNEL ||
        data.direction !== 'response' ||
        data.requestId !== options.requestId
      ) {
        return;
      }
      finish(data.stored === true);
    }

    win.addEventListener('message', onMessage);
    timer = setTimeout(() => finish(false), options.timeoutMs);
    // Campos do protocolo por último: a proposta não os sobrescreve.
    win.postMessage(
      { ...proposal, channel: VAULT_EDIT_CHANNEL, direction: 'request', requestId: options.requestId },
      options.targetOrigin,
    );
  });
}
