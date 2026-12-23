// @vitest-environment jsdom
// P148: a busca na rede local pertence à sessão que a começou. Se uma sessão nova nasce
// enquanto o pedido está em voo, o blob da antiga é descartado — não é decifrado com a
// chave nova (o ECIES lançaria e viraria rejeição sem tratamento) nem grava na sessão nova.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState, VaultEntry } from '../session/sessionState';
import { hexToBytes } from '../util/bytes';

const decrypt = vi.hoisted(() =>
  vi.fn<(blob: Uint8Array, priv: Uint8Array) => Promise<Uint8Array>>(),
);

vi.mock('../crypto/ecies', () => ({ decrypt }));
vi.mock('wxt/browser', () => ({
  browser: {
    i18n: { getUILanguage: () => 'en' },
    runtime: { getManifest: () => ({ version: '0.0.0' }) },
    tabs: { create: vi.fn() },
  },
}));
vi.mock('../updateCheck', () => ({ checkForUpdate: async () => null }));
vi.mock('./renderQr', () => ({ renderQrToCanvas: vi.fn(async () => {}) }));

const NOW = 1_000_000;
const KEY = 'truthid_vault_session';
const PRIVATE_HEX = '11'.repeat(32);
const ENTRIES: VaultEntry[] = [
  {
    id: '1',
    site: 'bank.com',
    url: '',
    username: 'maria',
    password: 'segredo-da-maria',
    notes: '',
    profiles: [],
  },
];
const BLOB_B64 = 'YmxvYg==';
const SESSION: SessionState = {
  status: 'showingQr',
  sessionId: 'a'.repeat(32),
  ephemeralPrivateKeyHex: PRIVATE_HEX,
  ephemeralPublicKeyHex: `02${'22'.repeat(32)}`,
  expiresAt: NOW + 60_000,
};

let session: Record<string, unknown>;
let sessionArea: ReturnType<typeof area>;
let fetchMock: ReturnType<typeof vi.fn>;

function area(data: Record<string, unknown>) {
  return {
    get: vi.fn(async (key: string) => (key in data ? { [key]: data[key] } : {})),
    set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(data, values)),
    remove: vi.fn(async (key: string) => void delete data[key]),
  };
}

const stored = () => session[KEY] as SessionState | undefined;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;

function okBlob(blob: string): Response {
  return { ok: true, json: async () => ({ blob }) } as unknown as Response;
}

function noBlob(): Response {
  return { ok: false } as unknown as Response;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  }
}

async function openPopup(state: SessionState): Promise<void> {
  session = { [KEY]: state };
  sessionArea = area(session);
  globalThis.chrome = {
    storage: { session: sessionArea, local: area({}) },
    runtime: {
      sendMessage: vi.fn(async () => undefined),
      onMessage: { addListener: vi.fn() },
    },
    alarms: { create: vi.fn() },
    permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true) },
    system: {
      network: {
        getNetworkInterfaces: (callback: (interfaces: unknown[]) => void) =>
          callback([{ name: 'wlan0', address: '192.168.1.10', prefixLength: 24 }]),
      },
    },
  } as unknown as typeof chrome;
  await import('../../entrypoints/popup/main');
  await settle();
}

/** `startNewSession` grava a sessão nova antes de trocar `currentState`; segurar o `set`
 * deixa o popup de fato sem sessão durante o await que o teste controla. */
function holdSessionWrites(): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionArea.set.mockImplementation(async (values: Record<string, unknown>) => {
    await gate;
    Object.assign(session, values);
  });
  return () => release();
}

async function switchSession(): Promise<SessionState> {
  $('#new-session-2').click();
  await settle();
  const fresh = stored();
  expect(fresh).toBeDefined();
  expect(fresh!.sessionId).not.toBe(SESSION.sessionId);
  expect(fresh!.status).toBe('showingQr');
  return JSON.parse(JSON.stringify(fresh)) as SessionState;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  // No jsdom o `import.meta.url` não é `file:`; o caminho sai do `__dirname`.
  const html = readFileSync(resolve(__dirname, '../../entrypoints/popup/index.html'), 'utf8');
  document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
  decrypt.mockReset();
  decrypt.mockResolvedValue(new TextEncoder().encode(JSON.stringify(ENTRIES)));
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // @ts-expect-error -- só existe em teste
  delete globalThis.chrome;
});

describe('busca na rede local presa à sessão que a começou (P148)', () => {
  it('controle: o blob da sessão atual é decifrado com a chave dela e vira o cofre', async () => {
    await openPopup(SESSION);
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));
    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';

    $('#manual-connect').click();
    await settle();

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt.mock.calls[0][1]).toEqual(hexToBytes(SESSION.ephemeralPrivateKeyHex));
    expect(stored()).toMatchObject({ status: 'received', entries: ENTRIES });
    expect($('#vault-view').hidden).toBe(false);
    expect($('#vault-list').textContent).toContain('maria');
  });

  it('IP manual: nova sessão durante o pedido descarta o blob antigo sem decifrar nem gravar', async () => {
    await openPopup(SESSION);
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';

    $('#manual-connect').click();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    resolveFetch(okBlob(BLOB_B64));
    await settle();

    expect(decrypt).not.toHaveBeenCalled();
    expect(stored()).toEqual(fresh);
    expect($('#vault-view').hidden).toBe(true);
    expect($('#vault-list').children).toHaveLength(0);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('IP manual: nova sessão durante um pedido sem resposta não mexe na tela nova', async () => {
    await openPopup(SESSION);
    let resolveFetch!: (value: Response) => void;
    fetchMock
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
      )
      .mockResolvedValue(noBlob());
    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';

    $('#manual-connect').click();
    await settle();
    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    resolveFetch(noBlob());
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual(fresh);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('buscar o celular: nova sessão durante a varredura descarta o blob antigo', async () => {
    await openPopup(SESSION);
    const resolvers: Array<(value: Response) => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    $('#find-button').click();
    await settle();
    expect(resolvers.length).toBeGreaterThan(0);

    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    resolvers.forEach((resolve, index) =>
      resolve(index === 0 ? okBlob(BLOB_B64) : noBlob()),
    );
    await settle();

    expect(decrypt).not.toHaveBeenCalled();
    expect(stored()).toEqual(fresh);
    expect($('#vault-view').hidden).toBe(true);
    expect($('#vault-list').children).toHaveLength(0);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('controle: achar o celular entrega o primeiro blob com a chave da sessão', async () => {
    await openPopup(SESSION);
    let calls = 0;
    fetchMock.mockImplementation(async () => (calls++ === 0 ? okBlob(BLOB_B64) : noBlob()));

    $('#find-button').click();
    await settle();

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt.mock.calls[0][1]).toEqual(hexToBytes(SESSION.ephemeralPrivateKeyHex));
    expect(stored()).toMatchObject({ status: 'received', entries: ENTRIES });
    expect($('#vault-list').textContent).toContain('maria');
  });

  it('permissão: nova sessão enquanto o navegador pergunta não inicia a varredura', async () => {
    await openPopup(SESSION);
    let releasePermission!: (value: boolean) => void;
    const permission = new Promise<boolean>((resolve) => {
      releasePermission = resolve;
    });
    vi.mocked(globalThis.chrome.permissions.contains).mockImplementationOnce(
      (() => permission) as never,
    );

    $('#find-button').click();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    releasePermission(true);
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(stored()).toEqual(fresh);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('permissão negada: nova sessão durante o pedido não mostra a recusa na tela nova', async () => {
    await openPopup(SESSION);
    let releasePermission!: (value: boolean) => void;
    const permission = new Promise<boolean>((resolve) => {
      releasePermission = resolve;
    });
    vi.mocked(globalThis.chrome.permissions.contains).mockImplementationOnce(
      (() => permission) as never,
    );
    // `contains` false leva `ensureHostPermission` a chamar `request`, que também recusa.
    globalThis.chrome.permissions.request = vi.fn(
      async () => false,
    ) as unknown as typeof chrome.permissions.request;

    $('#find-button').click();
    await settle();
    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    releasePermission(false);
    await settle();

    expect(globalThis.chrome.permissions.request).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stored()).toEqual(fresh);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('permissão: nova sessão ainda sendo criada não inicia a varredura', async () => {
    await openPopup(SESSION);
    let releasePermission!: (value: boolean) => void;
    const permission = new Promise<boolean>((resolve) => {
      releasePermission = resolve;
    });
    vi.mocked(globalThis.chrome.permissions.contains).mockImplementationOnce(
      (() => permission) as never,
    );

    $('#find-button').click();
    await settle();
    const release = holdSessionWrites();
    $('#new-session-2').click();
    await settle();
    // Premissa: `currentState` está nulo agora (sessão antiga apagada, gravação da nova pendente).
    expect(stored()).toBeUndefined();
    expect(sessionArea.set).toHaveBeenCalledTimes(1);

    releasePermission(true);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    release();
    await settle();
    const fresh = stored();
    expect(fresh).toMatchObject({ status: 'showingQr' });
    expect(fresh!.sessionId).not.toBe(SESSION.sessionId);
    expect($('#vault-view').hidden).toBe(true);
  });

  it('buscar o celular: nova sessão ainda sendo criada descarta o blob antigo', async () => {
    await openPopup(SESSION);
    const resolvers: Array<(value: Response) => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    $('#find-button').click();
    await settle();
    expect(resolvers.length).toBeGreaterThan(0);
    const release = holdSessionWrites();
    $('#new-session-2').click();
    await settle();
    // Premissa: `currentState` está nulo agora (sessão antiga apagada, gravação da nova pendente).
    expect(stored()).toBeUndefined();
    expect(sessionArea.set).toHaveBeenCalledTimes(1);

    resolvers.forEach((resolve, index) =>
      resolve(index === 0 ? okBlob(BLOB_B64) : noBlob()),
    );
    await settle();
    expect(decrypt).not.toHaveBeenCalled();

    release();
    await settle();
    const fresh = stored();
    expect(fresh).toMatchObject({ status: 'showingQr' });
    expect(fresh!.sessionId).not.toBe(SESSION.sessionId);
    expect($('#vault-list').children).toHaveLength(0);
  });

  it('IP manual: nova sessão ainda sendo criada descarta o blob antigo', async () => {
    await openPopup(SESSION);
    let resolveFetch!: (value: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';

    $('#manual-connect').click();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const release = holdSessionWrites();
    $('#new-session-2').click();
    await settle();
    // Premissa: `currentState` está nulo agora (sessão antiga apagada, gravação da nova pendente).
    expect(stored()).toBeUndefined();
    expect(sessionArea.set).toHaveBeenCalledTimes(1);

    resolveFetch(okBlob(BLOB_B64));
    await settle();
    expect(decrypt).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release();
    await settle();
    const fresh = stored();
    expect(fresh).toMatchObject({ status: 'showingQr' });
    expect(fresh!.sessionId).not.toBe(SESSION.sessionId);
    expect($('#vault-list').children).toHaveLength(0);
  });
});
