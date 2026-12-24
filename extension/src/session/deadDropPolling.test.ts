import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import {
  handleStartVaultDeadDropPoll,
  START_DEAD_DROP_POLL_MESSAGE,
  tryFetchDeadDrop,
} from './deadDropPolling';
import { computeIpnsName } from './ipnsKey';

// P137: só uma página da própria extensão (o popup) pode mandar começar a busca.
const BASE = 'chrome-extension://abcdef/';
const MESSAGE = { type: START_DEAD_DROP_POLL_MESSAGE };

function startFrom(senderUrl: string | undefined, base = BASE) {
  const start = vi.fn<() => void>();
  // Sem valor padrão para `senderUrl`: o `undefined` ("sem URL") tem de chegar cru.
  const started = handleStartVaultDeadDropPoll(MESSAGE, senderUrl, base, start);
  return { started, calls: start.mock.calls.length };
}

const ACCEPTED = { started: true, calls: 1 };
const REFUSED = { started: false, calls: 0 };

describe('handleStartVaultDeadDropPoll (P137)', () => {
  it('o popup inicia a busca 1 vez', () => {
    expect(startFrom(`${BASE}popup.html`)).toEqual(ACCEPTED);
  });

  it('outra URL da própria extensão (popup em aba, com query e hash) inicia a busca', () => {
    expect(startFrom(`${BASE}popup.html?x=1#pending`)).toEqual(ACCEPTED);
  });

  // A fiação: `background.ts` só é importado por `backgroundListeners.test.ts`, que não envia
  // mensagens dos tipos destes listeners nem dispara alarmes; este teste lê o texto do listener
  // e não prova o que o navegador põe em `sender.url`.
  it('o listener do background passa sender.url e a base da extensão, sem olhar a aba', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');
    const call = source.indexOf(
      "handleStartVaultDeadDropPoll(message, sender.url, chrome.runtime.getURL(''), () => {",
    );
    expect(call).toBeGreaterThan(-1);
    const listener = source.slice(
      source.lastIndexOf('chrome.runtime.onMessage.addListener(', call),
      source.indexOf('chrome.runtime.onMessage.addListener(', call),
    );

    expect(listener).toContain('pollDeadDropOnce()');
    expect(listener).not.toContain('sender.tab');
  });

  it('o popup no Firefox (moz-extension) inicia a busca', () => {
    const base = 'moz-extension://0f8c-uuid/';

    expect(startFrom(`${base}popup.html`, base)).toEqual(ACCEPTED);
  });

  it('recusa um content script numa página web', () => {
    expect(startFrom('https://bank.com/')).toEqual(REFUSED);
  });

  it('recusa remetente sem URL', () => {
    expect(startFrom(undefined)).toEqual(REFUSED);
  });

  it('recusa outra origem com prefixo parecido', () => {
    expect(startFrom('chrome-extension://abcdef.evil/popup.html')).toEqual(REFUSED);
  });

  it('recusa página que carrega a base no meio da URL', () => {
    expect(startFrom(`https://x.com/?u=${BASE}popup.html`)).toEqual(REFUSED);
  });

  it('recusa quando a base é vazia ou não termina em barra', () => {
    const casos = [
      { base: '', senderUrl: 'https://bank.com/' },
      { base: 'chrome-extension://abcdef', senderUrl: 'chrome-extension://abcdef.evil/popup.html' },
    ];
    const errados = casos
      .map((c) => ({ ...c, ...startFrom(c.senderUrl, c.base) }))
      .filter((r) => r.started || r.calls !== 0);

    expect(errados).toEqual([]);
  });

  it('ignora outro tipo de mensagem e mensagem vazia', () => {
    const casos = [{ type: 'outro' }, {}, undefined];
    const errados = casos
      .map((message) => {
        const start = vi.fn<() => void>();
        const started = handleStartVaultDeadDropPoll(message, `${BASE}popup.html`, BASE, start);
        return { message, started, calls: start.mock.calls.length };
      })
      .filter((r) => r.started || r.calls !== 0);

    expect(errados).toEqual([]);
  });
});

function fakeResponse(ok: boolean, body: Uint8Array = new Uint8Array()): Response {
  return {
    ok,
    arrayBuffer: async () => body.buffer as ArrayBuffer,
  } as Response;
}

describe('tryFetchDeadDrop', () => {
  const sessionId = '000102030405060708090a0b0c0d0e0f';

  it('devolve os bytes crus quando o gateway responde 200', async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    const fetchGateway = vi.fn(async () => fakeResponse(true, body));

    const result = await tryFetchDeadDrop(sessionId, { fetchGateway });

    expect(result).toEqual(body);
  });

  it('devolve null quando o gateway responde não-200 (ex: 500 de nome não propagado)', async () => {
    const fetchGateway = vi.fn(async () => fakeResponse(false));

    const result = await tryFetchDeadDrop(sessionId, { fetchGateway });

    expect(result).toBeNull();
  });

  it('devolve null (não lança) em erro de rede', async () => {
    const fetchGateway = vi.fn(async () => {
      throw new Error('network down');
    });

    const result = await tryFetchDeadDrop(sessionId, { fetchGateway });

    expect(result).toBeNull();
  });

  it('busca a URL /ipns/<nome> derivado do sessionId, com cache-busting e no-store', async () => {
    const fetchGateway = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) => fakeResponse(true),
    );
    const expectedName = computeIpnsName(sessionId);

    await tryFetchDeadDrop(sessionId, {
      fetchGateway,
      gatewayUrl: 'https://gateway.example',
    });

    expect(fetchGateway).toHaveBeenCalledTimes(1);
    const [url, init] = fetchGateway.mock.calls[0];
    expect(url).toMatch(
      new RegExp(`^https://gateway\\.example/ipns/${expectedName}\\?cachebust=\\d+$`),
    );
    expect((init as RequestInit).cache).toBe('no-store');
  });
});
