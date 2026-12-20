// Tetos da fila de propostas que a PÁGINA alimenta (P128 a, Sessão 298). Módulo
// puro, sem `chrome`: `contentProposal.ts` (que o MAIN world também importa) e
// `pendingEdits.ts` (só background e popup) usam estas constantes e o erro.
//
// Valem só para propostas do canal `__truthid_vault_edit__`; a popup chama
// `addPendingEdit` sem `limits` e nunca é recusada. Decisões do dono (2026-12-20):
// ao estourar, descarta a proposta NOVA, sem aviso.
//
// LIMITES ACEITOS (P128 a no PENDING): sem lista de sufixos públicos, o teto por site
// não segura quem tem DNS curinga (s1.evil.com, s2.evil.com…): em poucas navegações ele
// enche os 50 do total, e a senha legítima capturada em outro site passa a ser descartada
// em silêncio (antes do PR era sempre gravada) até a fila ser enviada ao Device. Quem
// controla um subdomínio de `bank.com` também enche a chave `bank.com` (o `rp_id` pode
// ser o domínio pai). Só o envio do lote esvazia a fila. Além disso, o `stored` que a
// página recebe do bridge é um sinal: um `stored:false` antes de 10 do próprio site pode
// indicar que a fila já tem muita coisa de OUTROS sites e da popup (sinal de atividade;
// `stored:false` também sai por prazo, gate da aba e filtro, então é só uma inferência).

/** Propostas na fila com o mesmo `site` (`rp_id` na passkey, host da aba na senha). */
export const MAX_PER_SITE = 10;
/** Propostas na fila, de qualquer origem (a popup também conta; a fila não marca origem). */
export const MAX_TOTAL = 50;
/** Bytes UTF-8 do JSON de UMA proposta saneada. Palpite; a 1ª rodada mede uma legítima. */
export const MAX_PROPOSAL_BYTES = 32 * 1024;
/** Pedidos do canal esperando a cadeia de gravação ao mesmo tempo, no background todo. */
export const MAX_IN_FLIGHT = 50;
/** Pedidos do canal em voo por aba: há 2 produtores legítimos (senha e passkey). */
export const MAX_IN_FLIGHT_PER_TAB = 2;

export interface QueueLimits {
  maxPerSite: number;
  maxTotal: number;
}

export const DEFAULT_QUEUE_LIMITS: Readonly<QueueLimits> = Object.freeze({
  maxPerSite: MAX_PER_SITE,
  maxTotal: MAX_TOTAL,
});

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
 * solta é idempotente. Se uma promise de `storage.session` nunca resolver, a cadeia de
 * gravação inteira (`pendingEdits.ts`) para: os pedidos de qualquer aba ficam pendurados
 * até lotar as vagas da aba e, depois, as globais, e daí viram `stored:false` até o
 * service worker reiniciar. `max` e `maxPerKey` não são validados (hoje só constantes).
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
        if (released && !released) return;
        released = true;
        total -= 1;
        const left = (perKey.get(key) ?? 1) - 1;
        if (left <= 0) perKey.delete(key);
        else perKey.set(key, left);
      };
    },
  };
}
