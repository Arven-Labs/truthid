import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VAULT_EDIT_CHANNEL } from './bridgeRelay';
import { requestStore, type MessageEventLike, type WindowLike } from './storeRequest';

// P128 b (Sessão 297): o MAIN world pergunta ao bridge se a proposta ficou gravada
// e só entrega a passkey ao site se a resposta for `stored: true`, dentro do prazo.
// O `win` falso devolve cada post aos próprios ouvintes, de forma assíncrona e com
// `source` igual ao `win`, como a janela real faz (o pedido volta como eco).

const TIMEOUT = 5000;
const PROPOSTA = { site: 'bank.com', url: 'https://bank.com', username: 'ana', password: '', notes: '' };

function fakeWindow() {
  const listeners = new Set<(e: MessageEventLike) => void>();
  const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
  const win: WindowLike = {
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
    postMessage: (message, targetOrigin) => {
      posted.push({ message: message as Record<string, unknown>, targetOrigin });
      queueMicrotask(() => {
        for (const l of [...listeners]) l({ source: win, data: message });
      });
    },
  };
  const deliver = (data: unknown, source: unknown = win): void => {
    for (const l of [...listeners]) l({ source, data });
  };
  return { win, posted, deliver, listeners };
}

function resposta(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { channel: VAULT_EDIT_CHANNEL, direction: 'response', requestId: 'r1', stored: true, ...over };
}

async function iniciar(timeoutMs = TIMEOUT) {
  const w = fakeWindow();
  const promessa = requestStore(w.win, PROPOSTA, { requestId: 'r1', targetOrigin: 'https://bank.com', timeoutMs });
  let resolvida: boolean | undefined;
  void promessa.then((v) => {
    resolvida = v;
  });
  // Deixa o eco do pedido chegar aos ouvintes antes de qualquer resposta.
  await vi.advanceTimersByTimeAsync(0);
  return { ...w, promessa, estado: () => resolvida };
}

describe('requestStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('posta o pedido com o canal, direction request, requestId e a proposta, para a origem da página', async () => {
    const w = await iniciar();
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0].targetOrigin).toBe('https://bank.com');
    expect(w.posted[0].message).toStrictEqual({
      channel: VAULT_EDIT_CHANNEL,
      direction: 'request',
      requestId: 'r1',
      ...PROPOSTA,
    });
    w.deliver(resposta());
    await expect(w.promessa).resolves.toBe(true);
  });

  it('os campos do protocolo não podem ser sobrescritos por uma proposta que traga os mesmos nomes', async () => {
    const w = fakeWindow();
    const promessa = requestStore(
      w.win,
      { ...PROPOSTA, channel: 'forjado', direction: 'response', requestId: 'forjado' },
      { requestId: 'r1', targetOrigin: 'https://bank.com', timeoutMs: TIMEOUT },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(w.posted[0].message).toMatchObject({ channel: VAULT_EDIT_CHANNEL, direction: 'request', requestId: 'r1' });
    w.deliver(resposta({ stored: false }));
    await expect(promessa).resolves.toBe(false);
  });

  it('o eco do próprio pedido não resolve nada; a resposta seguinte vale', async () => {
    const w = await iniciar();
    // Premissa: o eco do pedido (direction request, mesmo requestId) já chegou aos ouvintes.
    expect(w.posted).toHaveLength(1);
    expect(w.estado()).toBeUndefined();
    w.deliver({ ...w.posted[0].message, stored: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado()).toBeUndefined();
    w.deliver(resposta());
    await expect(w.promessa).resolves.toBe(true);
  });

  it('stored false: resolve false na hora', async () => {
    const w = await iniciar();
    w.deliver(resposta({ stored: false }));
    await expect(w.promessa).resolves.toBe(false);
  });

  it('stored que não é exatamente true (string, número): false', async () => {
    const errados: string[] = [];
    for (const stored of ['true', 1, 'yes', {}, null]) {
      const w = await iniciar();
      w.deliver(resposta({ stored }));
      await vi.advanceTimersByTimeAsync(0);
      if (w.estado() !== false) errados.push(JSON.stringify(stored) + ' -> ' + String(w.estado()));
      await w.promessa;
    }
    expect(errados).toEqual([]);
  });

  it('resposta de outro requestId é ignorada', async () => {
    const w = await iniciar();
    w.deliver(resposta({ requestId: 'outro', stored: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado()).toBeUndefined();
    // Se a de outro id tivesse valido, o resultado seria true; a do id certo diz false.
    w.deliver(resposta({ stored: false }));
    await expect(w.promessa).resolves.toBe(false);
  });

  it('resposta de outra janela (source diferente) é ignorada', async () => {
    const w = await iniciar();
    w.deliver(resposta({ stored: true }), { outra: 'janela' });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado()).toBeUndefined();
    w.deliver(resposta({ stored: false }));
    await expect(w.promessa).resolves.toBe(false);
  });

  it('outro canal ou dado que não é objeto: ignorado', async () => {
    const w = await iniciar();
    w.deliver(resposta({ channel: '__outro__', stored: true }));
    w.deliver(null);
    w.deliver('texto');
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado()).toBeUndefined();
    w.deliver(resposta({ stored: false }));
    await expect(w.promessa).resolves.toBe(false);
  });

  it('sem resposta: ainda espera 1 ms antes do prazo e resolve false no prazo', async () => {
    const w = await iniciar(TIMEOUT);
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
    expect(w.estado()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(w.estado()).toBe(false);
  });

  it('remove a escuta ao resolver, por resposta e por prazo', async () => {
    const porResposta = await iniciar();
    expect(porResposta.listeners.size).toBe(1);
    porResposta.deliver(resposta());
    await porResposta.promessa;
    expect(porResposta.listeners.size).toBe(0);

    const porPrazo = await iniciar();
    expect(porPrazo.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await porPrazo.promessa;
    expect(porPrazo.listeners.size).toBe(0);
  });

  it('resposta depois do prazo não muda o resultado', async () => {
    const w = await iniciar();
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(w.estado()).toBe(false);
    w.deliver(resposta());
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado()).toBe(false);
  });
});
