import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VAULT_EDIT_START_DEAD_DROP_PUBLISH_MESSAGE } from '../autofill/messages';
import { deriveDeadDropKey } from './deadDropIpnsKey';
import { handleStartDeadDropPublish, publishDeadDrop } from './deadDropPublish';

const sessionIdHex = '000102030405060708090a0b0c0d0e0f';
const content = new Uint8Array([1, 2, 3, 4]);

function stubChromeStorage(kuboEndpointUrl: string | undefined): void {
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async () => (kuboEndpointUrl ? { truthid_vault_edit_pinning_provider: { kuboEndpointUrl } } : {})),
      },
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// P139: só uma página da própria extensão (o popup) pode mandar publicar no Kubo do usuário.
describe('handleStartDeadDropPublish (P139)', () => {
  const BASE = 'chrome-extension://abcdef/';
  const POPUP = `${BASE}popup.html`;
  const BODY = btoa(String.fromCharCode(...content));
  const VALID = {
    type: VAULT_EDIT_START_DEAD_DROP_PUBLISH_MESSAGE,
    sessionId: sessionIdHex,
    bodyBase64: BODY,
  };

  function run(message: Record<string, unknown> | undefined, senderUrl: string | undefined) {
    const publish = vi.fn<(sessionId: string, body: Uint8Array) => void>();
    const started = handleStartDeadDropPublish(message, senderUrl, BASE, publish);
    return { started, calls: publish.mock.calls };
  }

  // Acumula os casos que passaram quando deviam ser recusados.
  function accepted(cases: Array<[string, Record<string, unknown> | undefined, string | undefined]>) {
    return cases
      .map(([name, message, senderUrl]) => ({ name, ...run(message, senderUrl) }))
      .filter((r) => r.started || r.calls.length !== 0)
      .map((r) => r.name);
  }

  it('o popup publica 1 vez, com o sessionId e os bytes decodificados', () => {
    expect(run(VALID, POPUP)).toEqual({ started: true, calls: [[sessionIdHex, content]] });
  });

  it('recusa remetente que não é página da extensão', () => {
    expect(
      accepted([
        ['content script', VALID, 'https://bank.com/'],
        ['sem URL', VALID, undefined],
        ['prefixo parecido', VALID, 'chrome-extension://abcdef.evil/popup.html'],
      ]),
    ).toEqual([]);
  });

  it('recusa sessionId que não é 32 hex', () => {
    const casos: Array<[string, unknown]> = [
      ['31 caracteres', sessionIdHex.slice(1)],
      ['33 caracteres', `${sessionIdHex}0`],
      ['fora de hex', `${sessionIdHex.slice(1)}g`],
      ['número', 12345],
      ['vazio', ''],
      ['ausente', undefined],
    ];

    expect(accepted(casos.map(([name, sessionId]) => [name, { ...VALID, sessionId }, POPUP]))).toEqual([]);
  });

  it('recusa corpo ausente, vazio ou que não é texto', () => {
    const casos: Array<[string, unknown]> = [
      ['ausente', undefined],
      ['vazio', ''],
      ['número', 1234],
    ];

    expect(accepted(casos.map(([name, bodyBase64]) => [name, { ...VALID, bodyBase64 }, POPUP]))).toEqual([]);
  });

  it('ignora outro tipo de mensagem e mensagem vazia', () => {
    expect(
      accepted([
        ['outro tipo', { ...VALID, type: 'outro' }, POPUP],
        ['sem tipo', {}, POPUP],
        ['undefined', undefined, POPUP],
      ]),
    ).toEqual([]);
  });

  // A fiação: `background.ts` só é importado por `backgroundListeners.test.ts`; este teste lê o texto do listener.
  // Não prova o que o navegador põe em `sender.url`.
  it('o listener do background passa sender.url e a base da extensão, sem olhar a aba', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');
    const call = source.indexOf(
      "handleStartDeadDropPublish(message, sender.url, chrome.runtime.getURL(''), ",
    );
    expect(call).toBeGreaterThan(-1);
    const listener = source.slice(
      source.lastIndexOf('chrome.runtime.onMessage.addListener(', call),
      source.indexOf('chrome.runtime.onMessage.addListener(', call),
    );

    expect(listener).toMatch(/\(sessionId, content\) => \{\s*void publishDeadDrop\(sessionId, content\);\s*\}\);/);
    // Uma única chamada no arquivo: nenhuma publicação fora do callback checado.
    expect(source.match(/publishDeadDrop\(/g)).toHaveLength(1);
    expect(listener).not.toContain('sender.tab');
  });
});

describe('publishDeadDrop', () => {
  // P141: o `sessionId` é o segredo do qual sai a chave do conteúdo; o nó Kubo não pode recebê-lo.
  async function publishRecordingUrls(bodies: FormData[] = []): Promise<URL[]> {
    stubChromeStorage('http://192.168.1.53:5001');
    const urls: URL[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(new URL(String(input)));
        if (init?.body instanceof FormData) bodies.push(init.body);
        return new Response('{"Hash":"QmTest123"}', { status: 200 });
      }),
    );
    expect(await publishDeadDrop(sessionIdHex, content)).not.toBeNull();
    expect(urls.map((u) => u.pathname)).toEqual([
      '/api/v0/add',
      '/api/v0/key/import',
      '/api/v0/name/publish',
      '/api/v0/key/rm',
    ]);
    return urls;
  }

  it('nenhuma URL enviada ao Kubo contém o sessionId', async () => {
    const urls = await publishRecordingUrls();

    expect(urls.map(String).filter((u) => u.includes(sessionIdHex))).toEqual([]);
  });

  it('nenhum corpo enviado ao Kubo leva o sessionId, nem no nome do arquivo', async () => {
    const bodies: FormData[] = [];
    await publishRecordingUrls(bodies);
    const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

    // Por parte: campo, nome do arquivo, bytes como texto e bytes em hex.
    const parts: string[] = [];
    for (const form of bodies) {
      for (const [field, value] of form.entries()) {
        const file = value as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        parts.push(field, file.name, new TextDecoder().decode(bytes), hex(bytes));
      }
    }

    expect(parts).toEqual(expect.arrayContaining(['vault-edit.enc', 'key.bin', hex(content)]));
    expect(parts.filter((p) => p.includes(sessionIdHex))).toEqual([]);
  });

  it('import, publish e rm usam o mesmo nome de chave, feito do ipnsName', async () => {
    const [, importUrl, publishUrl, rmUrl] = await publishRecordingUrls();
    const keyName = `truthid-vault-edit-${deriveDeadDropKey(sessionIdHex).ipnsName}`;

    expect([
      importUrl.searchParams.get('arg'),
      publishUrl.searchParams.get('key'),
      rmUrl.searchParams.get('arg'),
    ]).toEqual([keyName, keyName, keyName]);
  });

  it('devolve null sem chamar fetch quando não há provider configurado', async () => {
    stubChromeStorage(undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await publishDeadDrop(sessionIdHex, content);

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('publica com sucesso: add -> key/import -> name/publish -> key/rm, devolve o ipnsName derivado', async () => {
    stubChromeStorage('http://192.168.1.53:5001');
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/api/v0/add')) {
        return new Response('{"Hash":"QmTest123"}\n', { status: 200 });
      }
      if (url.includes('/api/v0/key/import')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/api/v0/name/publish')) {
        return new Response('{"Name":"k51..."}', { status: 200 });
      }
      if (url.includes('/api/v0/key/rm')) {
        return new Response('{}', { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const expected = deriveDeadDropKey(sessionIdHex);
    const result = await publishDeadDrop(sessionIdHex, content);

    expect(result).toBe(expected.ipnsName);
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain('/api/v0/add');
    expect(calls[1]).toContain('/api/v0/key/import');
    expect(calls[1]).toContain('format=libp2p-protobuf-cleartext');
    expect(calls[2]).toContain('/api/v0/name/publish');
    expect(calls[2]).toContain('arg=%2Fipfs%2FQmTest123');
    expect(calls[3]).toContain('/api/v0/key/rm');
  });

  it('trata "already exists" no key/import como sucesso, continua pro publish', async () => {
    stubChromeStorage('http://192.168.1.53:5001');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v0/add')) return new Response('{"Hash":"QmTest123"}', { status: 200 });
      if (url.includes('/api/v0/key/import')) return new Response('key already exists', { status: 500 });
      if (url.includes('/api/v0/name/publish')) return new Response('{"Name":"k51..."}', { status: 200 });
      if (url.includes('/api/v0/key/rm')) return new Response('{}', { status: 200 });
      throw new Error(`unexpected url: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await publishDeadDrop(sessionIdHex, content);
    expect(result).not.toBeNull();
  });

  it('devolve null (best-effort) se o kubo add falhar', async () => {
    stubChromeStorage('http://192.168.1.53:5001');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));

    const result = await publishDeadDrop(sessionIdHex, content);
    expect(result).toBeNull();
  });

  it('devolve null (best-effort) se o name/publish falhar, mesmo com add/import ok', async () => {
    stubChromeStorage('http://192.168.1.53:5001');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v0/add')) return new Response('{"Hash":"QmTest123"}', { status: 200 });
      if (url.includes('/api/v0/key/import')) return new Response('{}', { status: 200 });
      if (url.includes('/api/v0/name/publish')) return new Response('boom', { status: 500 });
      if (url.includes('/api/v0/key/rm')) return new Response('{}', { status: 200 });
      throw new Error(`unexpected url: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await publishDeadDrop(sessionIdHex, content);
    expect(result).toBeNull();
  });
});
