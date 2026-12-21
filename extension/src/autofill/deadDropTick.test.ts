import { describe, expect, it, vi } from 'vitest';
import { CLOCK_BACK_TOLERANCE_MS, pollAutofillDeadDropOnce } from './deadDropTick';
import { AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE } from './messages';
import { encodeAlarmName } from '../session/autofillDeadDropAlarm';
import { AUTOFILL_ADDRESS_QR_TTL_MS, AUTOFILL_CREDITCARD_QR_TTL_MS } from '../session/qrPayload';
import { bytesToBase64 } from '../util/bytes';

// Teto de criação do alarme (`deadDropStart.ts`: o maior TTL de QR de autofill + 1 min de folga).
const MAX_QR_TTL_MS = Math.max(AUTOFILL_ADDRESS_QR_TTL_MS, AUTOFILL_CREDITCARD_QR_TTL_MS);
const FOLGA_MS = 60_000;

// P138: o tick do alarme entrega o blob só à aba que pediu (`tabs.sendMessage`), não por broadcast.
const SESSION_ID = '0123456789abcdef0123456789abcdef';
const NOW = 1_700_000_000_000;
const EXPIRES_AT = NOW + 60_000;
const TAB_ID = 7;
const BLOB = new Uint8Array([1, 2, 3, 250]);

function deps(blob: Uint8Array | null = BLOB, now = NOW) {
  const calls: string[] = [];
  const fetchDeadDrop = vi.fn(async (_sessionId: string) => {
    calls.push('fetch');
    return blob;
  });
  const clearAlarm = vi.fn((_name: string) => {
    calls.push('clear');
  });
  const sendToTab = vi.fn(async (_tabId: number, _message: unknown) => {
    calls.push('send');
  });
  return { calls, fetchDeadDrop, clearAlarm, sendToTab, now: () => now };
}

describe('pollAutofillDeadDropOnce (P138)', () => {
  const name = encodeAlarmName(SESSION_ID, EXPIRES_AT, TAB_ID);

  it('com blob, entrega à aba que pediu, uma vez, e limpa o alarme antes de enviar', async () => {
    const d = deps();

    await pollAutofillDeadDropOnce(name, d);

    expect(d.fetchDeadDrop.mock.calls).toEqual([[SESSION_ID]]);
    expect(d.sendToTab.mock.calls).toEqual([
      [
        TAB_ID,
        {
          type: AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE,
          sessionId: SESSION_ID,
          blob: bytesToBase64(BLOB),
        },
      ],
    ]);
    expect(d.clearAlarm.mock.calls).toEqual([[name]]);
    expect(d.calls).toEqual(['fetch', 'clear', 'send']);
  });

  it('o id da aba vem do nome do alarme (outra aba, outro destino)', async () => {
    const d = deps();

    await pollAutofillDeadDropOnce(encodeAlarmName(SESSION_ID, EXPIRES_AT, 4242), d);

    expect(d.sendToTab.mock.calls.map((c) => c[0])).toEqual([4242]);
  });

  it('sem blob ainda, não entrega nem limpa (tenta no próximo minuto)', async () => {
    const d = deps(null);

    await pollAutofillDeadDropOnce(name, d);

    expect(d.fetchDeadDrop).toHaveBeenCalledTimes(1);
    expect(d.sendToTab).not.toHaveBeenCalled();
    expect(d.clearAlarm).not.toHaveBeenCalled();
  });

  it('alarme vencido: limpa e não busca nem entrega', async () => {
    const d = deps(BLOB, EXPIRES_AT + 1);

    await pollAutofillDeadDropOnce(name, d);

    expect(d.clearAlarm.mock.calls).toEqual([[name]]);
    expect(d.fetchDeadDrop).not.toHaveBeenCalled();
    expect(d.sendToTab).not.toHaveBeenCalled();
  });

  it('no instante exato do vencimento ainda busca (vence só depois dele)', async () => {
    const d = deps(BLOB, EXPIRES_AT);

    await pollAutofillDeadDropOnce(name, d);

    expect(d.fetchDeadDrop).toHaveBeenCalledTimes(1);
  });

  it('alarme com o prefixo mas no formato antigo ou indecifrável: limpa, não busca, não entrega', async () => {
    const prefixo = 'truthid-autofill-dead-drop-poll:';
    const nomes = [
      `${prefixo}${SESSION_ID}:${EXPIRES_AT}`,
      `${prefixo}lixo`,
      `${prefixo}x:y:1e15:7`,
    ];

    const errados: string[] = [];
    for (const nome of nomes) {
      const d = deps();
      await pollAutofillDeadDropOnce(nome, d);
      if (JSON.stringify(d.clearAlarm.mock.calls) !== JSON.stringify([[nome]])) {
        errados.push(`${nome}: não limpou`);
      }
      if (d.fetchDeadDrop.mock.calls.length > 0) errados.push(`${nome}: buscou`);
      if (d.sendToTab.mock.calls.length > 0) errados.push(`${nome}: entregou`);
    }

    expect(errados).toEqual([]);
  });

  it('nome antigo montado à mão que ainda decodifica (sessionId não hex, expiresAt além do teto): limpa e não busca', async () => {
    const prefixo = 'truthid-autofill-dead-drop-poll:';
    const alem = NOW + 60 * 60_000;
    const antigosQueDecodificam = [
      `${prefixo}${SESSION_ID}:9007199254740991:7`,
      `${prefixo}zz:${EXPIRES_AT}:7`,
      `${prefixo}${SESSION_ID}:${alem}:7`,
    ];

    // controle: o mesmo formato, com sessionId hex e expiresAt dentro do teto, busca e entrega.
    const controle = deps();
    await pollAutofillDeadDropOnce(`${prefixo}${SESSION_ID}:${EXPIRES_AT}:7`, controle);
    expect(controle.sendToTab).toHaveBeenCalledTimes(1);

    const errados: string[] = [];
    for (const nome of antigosQueDecodificam) {
      const d = deps();
      await pollAutofillDeadDropOnce(nome, d);
      if (JSON.stringify(d.clearAlarm.mock.calls) !== JSON.stringify([[nome]])) {
        errados.push(`${nome}: não limpou`);
      }
      if (d.fetchDeadDrop.mock.calls.length > 0) errados.push(`${nome}: buscou`);
      if (d.sendToTab.mock.calls.length > 0) errados.push(`${nome}: entregou`);
    }

    expect(errados).toEqual([]);
  });

  it('o teto vale no limite: now + maior TTL + 1 min + tolerância de relógio ainda busca, 1 ms acima limpa', async () => {
    const limite = NOW + MAX_QR_TTL_MS + FOLGA_MS + CLOCK_BACK_TOLERANCE_MS;
    const noLimite = deps();
    const acima = deps();

    await pollAutofillDeadDropOnce(encodeAlarmName(SESSION_ID, limite, TAB_ID), noLimite);
    await pollAutofillDeadDropOnce(encodeAlarmName(SESSION_ID, limite + 1, TAB_ID), acima);

    expect(noLimite.fetchDeadDrop).toHaveBeenCalledTimes(1);
    expect(acima.fetchDeadDrop).not.toHaveBeenCalled();
    expect(acima.clearAlarm).toHaveBeenCalledTimes(1);
  });

  it('a tolerância a relógio recuado é 10 min (valor decidido pelo dono, 2026-12-21)', () => {
    // Literal de propósito: os outros testes leem a constante, e com ela em 0 todos passariam.
    expect(CLOCK_BACK_TOLERANCE_MS).toBe(600_000);
  });

  it('relógio que recuou com o QR aberto: alarme legítimo criado no teto ainda busca até a tolerância; além dela, limpa', async () => {
    const noTeto = NOW + MAX_QR_TTL_MS + FOLGA_MS; // o maior expiresAt que a criação aceitou em NOW
    const nome = encodeAlarmName(SESSION_ID, noTeto, TAB_ID);
    const recuos = [0, CLOCK_BACK_TOLERANCE_MS - 1, CLOCK_BACK_TOLERANCE_MS];

    const errados: string[] = [];
    for (const recuo of recuos) {
      const d = deps(BLOB, NOW - recuo);
      await pollAutofillDeadDropOnce(nome, d);
      if (d.fetchDeadDrop.mock.calls.length !== 1) errados.push(`recuo ${recuo}: não buscou`);
      if (d.sendToTab.mock.calls.length !== 1) errados.push(`recuo ${recuo}: não entregou`);
    }

    const alemDaTolerancia = deps(BLOB, NOW - CLOCK_BACK_TOLERANCE_MS - 1);
    await pollAutofillDeadDropOnce(nome, alemDaTolerancia);
    if (alemDaTolerancia.fetchDeadDrop.mock.calls.length !== 0) errados.push('recuo + 1 ms: buscou');
    if (alemDaTolerancia.clearAlarm.mock.calls.length !== 1) errados.push('recuo + 1 ms: não limpou');

    expect(errados).toEqual([]);
  });

  it('nome que não é de autofill não é tocado (o alarme é de outro tratador)', async () => {
    const d = deps();

    await pollAutofillDeadDropOnce('truthid-dead-drop-poll', d);

    expect(d.clearAlarm).not.toHaveBeenCalled();
    expect(d.fetchDeadDrop).not.toHaveBeenCalled();
    expect(d.sendToTab).not.toHaveBeenCalled();
  });

  it('aba fechada (sendToTab rejeita): o tick não lança', async () => {
    const d = deps();
    d.sendToTab.mockRejectedValueOnce(new Error('Could not establish connection'));

    await expect(pollAutofillDeadDropOnce(name, d)).resolves.toBeUndefined();
    expect(d.clearAlarm.mock.calls).toEqual([[name]]);
  });
});
