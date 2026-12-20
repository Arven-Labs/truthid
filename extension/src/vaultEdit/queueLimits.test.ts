import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUEUE_LIMITS,
  MAX_IN_FLIGHT,
  MAX_IN_FLIGHT_PER_TAB,
  MAX_PER_SITE,
  MAX_PROPOSAL_BYTES,
  MAX_TOTAL,
  QueueFullError,
  createInFlightGate,
  utf8Size,
} from './queueLimits';

// P128 a (Sessão 298). Valores da decisão do dono (2026-12-20, P128 a do PENDING.md):
// 10 por site, 50 no total, 32 KB por proposta; 50 em voo e 2 por aba (hipóteses).
describe('queueLimits: valores decididos', () => {
  it('os tetos são os da decisão', () => {
    expect(MAX_PER_SITE).toBe(10);
    expect(MAX_TOTAL).toBe(50);
    expect(MAX_PROPOSAL_BYTES).toBe(32 * 1024);
    expect(MAX_IN_FLIGHT).toBe(50);
    expect(MAX_IN_FLIGHT_PER_TAB).toBe(2);
    expect(DEFAULT_QUEUE_LIMITS).toStrictEqual({ maxPerSite: 10, maxTotal: 50 });
  });

  it('QueueFullError é um Error com nome próprio e texto fixo', () => {
    const erro = new QueueFullError();
    expect(erro).toBeInstanceOf(Error);
    expect(erro.name).toBe('QueueFullError');
    expect(erro.message).toBe('fila de propostas cheia');
  });
});

describe('utf8Size: bytes, não unidades UTF-16', () => {
  it('conta 1, 2, 3 e 4 bytes por caractere', () => {
    expect([utf8Size('a'), utf8Size('é'), utf8Size('一'), utf8Size('😀')]).toEqual([1, 2, 3, 4]);
  });
});

describe('createInFlightGate', () => {
  it('teto global: o (max+1)-ésimo pedido é recusado, mesmo de outra chave', () => {
    const gate = createInFlightGate({ max: 3, maxPerKey: 3 });
    const vagas = [gate.tryEnter('a'), gate.tryEnter('b'), gate.tryEnter('c')];
    // Premissa: as três primeiras entraram.
    expect(vagas.every((v) => v !== null)).toBe(true);
    expect(gate.tryEnter('d')).toBeNull();
  });

  it('teto por chave: a 3ª da mesma aba é recusada e outra aba entra', () => {
    const gate = createInFlightGate({ max: 50, maxPerKey: 2 });
    expect(gate.tryEnter('tab:1')).not.toBeNull();
    expect(gate.tryEnter('tab:1')).not.toBeNull();
    expect(gate.tryEnter('tab:1')).toBeNull();
    expect(gate.tryEnter('tab:2')).not.toBeNull();
  });

  it('soltar a vaga libera o teto global para outra chave', () => {
    const gate = createInFlightGate({ max: 2, maxPerKey: 2 });
    const a = gate.tryEnter('a');
    gate.tryEnter('b');
    expect(gate.tryEnter('c')).toBeNull();
    a?.();
    expect(gate.tryEnter('c')).not.toBeNull();
  });

  it('soltar a vaga libera o teto da própria chave', () => {
    const gate = createInFlightGate({ max: 50, maxPerKey: 1 });
    const a = gate.tryEnter('a');
    expect(gate.tryEnter('a')).toBeNull();
    a?.();
    expect(gate.tryEnter('a')).not.toBeNull();
  });

  it('soltar duas vezes a mesma vaga só libera UMA (idempotente)', () => {
    const gate = createInFlightGate({ max: 2, maxPerKey: 2 });
    const primeira = gate.tryEnter('a');
    expect(gate.tryEnter('a')).not.toBeNull();
    // Premissa: cheio.
    expect(gate.tryEnter('a')).toBeNull();
    primeira?.();
    primeira?.();
    // Só uma vaga voltou: entra uma, a seguinte é recusada.
    expect(gate.tryEnter('a')).not.toBeNull();
    expect(gate.tryEnter('a')).toBeNull();
  });

  it('cada instância tem a sua contagem (sem estado de módulo)', () => {
    const um = createInFlightGate({ max: 1, maxPerKey: 1 });
    const dois = createInFlightGate({ max: 1, maxPerKey: 1 });
    expect(um.tryEnter('a')).not.toBeNull();
    expect(dois.tryEnter('a')).not.toBeNull();
  });
});
