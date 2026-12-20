// Tetos da fila de propostas que a PÁGINA alimenta (P128 a, Sessão 298). Módulo
// puro, sem `chrome`: `contentProposal.ts` (que o MAIN world também importa) e
// `pendingEdits.ts` (só background e popup) usam estas constantes e o erro.
//
// Valem só para propostas do canal `__truthid_vault_edit__`; a popup chama
// `addPendingEdit` sem `limits` e nunca é recusada. Decisões do dono (2026-12-20):
// ao estourar, descarta a proposta NOVA, sem aviso.

/** Propostas na fila com o mesmo `site` (`rp_id` na passkey, host da aba na senha). */
export const MAX_PER_SITE = 10;
/** Propostas na fila, de qualquer origem (a popup também conta; a fila não marca origem). */
export const MAX_TOTAL = 50;
/** Bytes UTF-8 do JSON de UMA proposta saneada. Palpite; a 1ª rodada mede uma legítima. */
export const MAX_PROPOSAL_BYTES = 32 * 1024;
/** Pedidos do canal esperando a cadeia de gravação ao mesmo tempo, no background todo. */
export const MAX_IN_FLIGHT = 50;
/** Pedidos do canal em voo por aba: o produtor legítimo manda 1 por vez. */
export const MAX_IN_FLIGHT_PER_TAB = 2;

export interface QueueLimits {
  maxPerSite: number;
  maxTotal: number;
}

export const DEFAULT_QUEUE_LIMITS: QueueLimits = { maxPerSite: MAX_PER_SITE, maxTotal: MAX_TOTAL };

/** A fila já tem o máximo (por site ou no total): a proposta nova não é gravada. */
export class QueueFullError extends Error {
  constructor() {
    super('fila de propostas cheia');
    this.name = 'QueueFullError';
  }
}

export function utf8Size(text: string): number {
  return new TextEncoder().encode(text).length;
}

export interface InFlightGate {
  /** `null` se estourou o teto (global ou da chave); senão, a função que solta a vaga. */
  tryEnter(key: string): (() => void) | null;
}

/**
 * Conta, em memória e sem I/O, quantos pedidos do canal esperam a cadeia de gravação.
 * Uma instância por background (não é estado de módulo: cada teste cria a sua). A vaga
 * solta é idempotente. Se uma promise de `storage.session` nunca resolver, a vaga fica
 * presa até o service worker reiniciar (os pedidos seguintes da aba viram `stored:false`).
 */
export function createInFlightGate(options: { max?: number; maxPerKey?: number } = {}): InFlightGate {
  const max = options.max ?? MAX_IN_FLIGHT;
  const maxPerKey = options.maxPerKey ?? MAX_IN_FLIGHT_PER_TAB;
  let total = 0;
  const perKey = new Map<string, number>();
  return {
    tryEnter(key) {
      const current = perKey.get(key) ?? 0;
      if (total >= max || current >= maxPerKey) return null;
      total += 1;
      perKey.set(key, current + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total -= 1;
        const left = (perKey.get(key) ?? 1) - 1;
        if (left <= 0) perKey.delete(key);
        else perKey.set(key, left);
      };
    },
  };
}
