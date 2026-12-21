import { describe, expect, it, vi } from 'vitest';
import { handleStartDeadDropPoll } from './deadDropStart';
import { AUTOFILL_START_DEAD_DROP_POLL_MESSAGE } from './messages';
import { encodeAlarmName } from '../session/autofillDeadDropAlarm';
import { SESSION_TTL_MS } from '../session/qrPayload';

// P135: `sessionId` de `randomSessionId()` (32 hex minúsculos) e o relógio fixo dos testes.
const SESSION_ID = '0123456789abcdef0123456789abcdef';
const NOW = 1_700_000_000_000;
const FOLGA_MS = 60_000;

function start(message: Record<string, unknown> | undefined) {
  const createAlarm = vi.fn<(name: string) => void>();
  const created = handleStartDeadDropPoll(message, createAlarm, NOW);
  return { created, createAlarm };
}

function valid(overrides: Record<string, unknown> = {}) {
  return {
    type: AUTOFILL_START_DEAD_DROP_POLL_MESSAGE,
    sessionId: SESSION_ID,
    expiresAt: NOW + SESSION_TTL_MS,
    ...overrides,
  };
}

describe('handleStartDeadDropPoll (P135)', () => {
  it('com sessionId e expiresAt do QR, cria 1 alarme com o nome codificado', () => {
    const { created, createAlarm } = start(valid());

    expect(created).toBe(true);
    expect(createAlarm.mock.calls).toEqual([[encodeAlarmName(SESSION_ID, NOW + SESSION_TTL_MS)]]);
  });

  it('o teto é o TTL do QR mais 1 min de folga: no limite cria, 1 ms acima não', () => {
    const noLimite = start(valid({ expiresAt: NOW + SESSION_TTL_MS + FOLGA_MS }));
    const acima = start(valid({ expiresAt: NOW + SESSION_TTL_MS + FOLGA_MS + 1 }));

    expect(noLimite.created).toBe(true);
    expect(acima.created).toBe(false);
    expect(acima.createAlarm).not.toHaveBeenCalled();
  });

  it('expiresAt já vencido ou igual a agora não cria alarme', () => {
    expect(start(valid({ expiresAt: NOW + 1 })).created).toBe(true);

    const errados = [NOW, NOW - 1, NOW - SESSION_TTL_MS]
      .map((expiresAt) => ({ expiresAt, ...start(valid({ expiresAt })) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `expiresAt=${r.expiresAt} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('expiresAt que não é inteiro finito não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos: unknown[] = [1e15, Infinity, NaN, String(NOW + SESSION_TTL_MS), NOW + 1.5, undefined, null];
    const errados = casos
      .map((expiresAt) => ({ expiresAt, ...start(valid({ expiresAt })) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `expiresAt=${String(r.expiresAt)} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('sessionId fora de 32 hex minúsculos não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos: unknown[] = [
      'x:y',
      '../a',
      SESSION_ID.slice(1),
      `${SESSION_ID}0`,
      SESSION_ID.toUpperCase(),
      `${SESSION_ID.slice(0, 30)}:1`,
      42,
      undefined,
    ];
    const errados = casos
      .map((sessionId) => ({ sessionId, ...start(valid({ sessionId })) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `sessionId=${String(r.sessionId)} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('outro tipo de mensagem, ou mensagem ausente, não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos = [valid({ type: 'truthid-autofill-sweep' }), valid({ type: undefined }), undefined];
    const errados = casos
      .map((message) => start(message))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0);

    expect(errados).toEqual([]);
  });
});

// Etapa 0 do P135 (medição, removida no commit da correção): o que o handler de hoje faz
// com o que o corpo manda. Passa sobre o esqueleto, que repete o comportamento atual.
describe('P135 medição: o comportamento de hoje', () => {
  it('cria alarme para sessionId com caracteres de caminho e expiresAt de milhões de anos', () => {
    const { created, createAlarm } = start(valid({ sessionId: 'x:y/../z', expiresAt: 1e15 }));

    expect(created).toBe(true);
    expect(createAlarm.mock.calls).toEqual([[encodeAlarmName('x:y/../z', 1e15)]]);
  });
});
