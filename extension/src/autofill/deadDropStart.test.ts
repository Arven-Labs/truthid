import { describe, expect, it, vi } from 'vitest';
import { handleStartDeadDropPoll } from './deadDropStart';
import { AUTOFILL_START_DEAD_DROP_POLL_MESSAGE } from './messages';
import { decodeAlarmName, encodeAlarmName } from '../session/autofillDeadDropAlarm';
import {
  AUTOFILL_ADDRESS_QR_TTL_MS,
  AUTOFILL_CREDITCARD_QR_TTL_MS,
  buildAutofillAddressQrPayload,
  buildAutofillCreditCardQrPayload,
} from '../session/qrPayload';

// P135: `sessionId` de `randomSessionId()` (32 hex minúsculos) e o relógio fixo dos testes.
const SESSION_ID = '0123456789abcdef0123456789abcdef';
const EPHEMERAL_PUB_KEY = 'ab'.repeat(33);
const NOW = 1_700_000_000_000;
const FOLGA_MS = 60_000;
const MAX_QR_TTL_MS = Math.max(AUTOFILL_ADDRESS_QR_TTL_MS, AUTOFILL_CREDITCARD_QR_TTL_MS);
// Um `expiresAt` que não coincide com nenhum limite nem TTL: o nome do alarme tem de levá-lo cru.
const EXPIRES_AT = NOW + 12_345;

// P138: o id da aba do content script que pediu (`sender.tab.id`, dado do navegador).
const TAB_ID = 7;

// Sem valor padrão no `tabId`: um padrão trocaria o `undefined` ("sem aba") por `TAB_ID`.
function startWithTab(message: Record<string, unknown> | undefined, tabId: unknown) {
  const createAlarm = vi.fn<(name: string) => void>();
  const created = handleStartDeadDropPoll(message, tabId, createAlarm, NOW);
  return { created, createAlarm };
}

function start(message: Record<string, unknown> | undefined) {
  return startWithTab(message, TAB_ID);
}

function valid(overrides: Record<string, unknown> = {}) {
  return {
    type: AUTOFILL_START_DEAD_DROP_POLL_MESSAGE,
    sessionId: SESSION_ID,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

describe('handleStartDeadDropPoll (P135)', () => {
  it('com sessionId e expiresAt válidos, cria 1 alarme com o nome codificado e o expiresAt cru', () => {
    const { created, createAlarm } = start(valid());

    expect(created).toBe(true);
    expect(createAlarm.mock.calls).toEqual([[encodeAlarmName(SESSION_ID, EXPIRES_AT, TAB_ID)]]);
  });

  it('P138: o alarme carrega o id da aba que pediu (decodifica de volta)', () => {
    const casos = [0, TAB_ID, 4242];
    const errados = casos
      .map((tabId) => ({ tabId, ...startWithTab(valid(), tabId) }))
      .filter(
        (r) =>
          !r.created ||
          JSON.stringify(decodeAlarmName(String(r.createAlarm.mock.calls[0]?.[0]))) !==
            JSON.stringify({ sessionId: SESSION_ID, expiresAtMs: EXPIRES_AT, tabId: r.tabId }),
      )
      .map((r) => `tabId=${r.tabId} não foi para o nome do alarme`);

    expect(errados).toEqual([]);
  });

  it('P138: pedido sem aba (tabId ausente, negativo, fração, texto, NaN) não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos: unknown[] = [undefined, null, -1, 1.5, NaN, Infinity, '7', 2 ** 53];
    const errados = casos
      .map((tabId) => ({ tabId, ...startWithTab(valid(), tabId) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `tabId=${String(r.tabId)} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('aceita o expiresAt que os construtores reais dos QRs de endereço e de cartão geram', () => {
    const emissores = {
      endereco: buildAutofillAddressQrPayload(SESSION_ID, EPHEMERAL_PUB_KEY, NOW).expiresAt,
      cartao: buildAutofillCreditCardQrPayload(SESSION_ID, EPHEMERAL_PUB_KEY, NOW).expiresAt,
    };

    const errados = Object.entries(emissores)
      .map(([emissor, expiresAt]) => ({ emissor, expiresAt, ...start(valid({ expiresAt })) }))
      .filter(
        (r) =>
          !r.created ||
          JSON.stringify(r.createAlarm.mock.calls) !==
            JSON.stringify([[encodeAlarmName(SESSION_ID, r.expiresAt, TAB_ID)]]),
      )
      .map((r) => `${r.emissor}: expiresAt=${r.expiresAt} não gerou o alarme esperado`);

    expect(errados).toEqual([]);
  });

  it('o teto é o maior TTL de QR de autofill mais 1 min de folga: no limite cria, 1 ms acima não', () => {
    const limite = NOW + MAX_QR_TTL_MS + FOLGA_MS;
    const noLimite = start(valid({ expiresAt: limite }));
    const acima = start(valid({ expiresAt: limite + 1 }));

    expect(noLimite.created).toBe(true);
    expect(noLimite.createAlarm.mock.calls).toEqual([[encodeAlarmName(SESSION_ID, limite, TAB_ID)]]);
    expect(acima.created).toBe(false);
    expect(acima.createAlarm).not.toHaveBeenCalled();
  });

  it('expiresAt de anos à frente (1e15, MAX_SAFE_INTEGER) não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos = [1e15, Number.MAX_SAFE_INTEGER];
    const errados = casos
      .map((expiresAt) => ({ expiresAt, ...start(valid({ expiresAt })) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `expiresAt=${r.expiresAt} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('expiresAt já vencido ou igual a agora não cria alarme', () => {
    expect(start(valid({ expiresAt: NOW + 1 })).created).toBe(true);

    const errados = [NOW, NOW - 1, NOW - MAX_QR_TTL_MS]
      .map((expiresAt) => ({ expiresAt, ...start(valid({ expiresAt })) }))
      .filter((r) => r.created || r.createAlarm.mock.calls.length > 0)
      .map((r) => `expiresAt=${r.expiresAt} criou alarme`);

    expect(errados).toEqual([]);
  });

  it('expiresAt que não é número inteiro (NaN, Infinity, fração, texto, ausente) não cria alarme', () => {
    expect(start(valid()).created).toBe(true);

    const casos: unknown[] = [NaN, Infinity, NOW + 1.5, String(EXPIRES_AT), undefined, null];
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
