// @vitest-environment jsdom
// P154: resposta malformada de um host da rede local (base64 inválido, blob que não decifra,
// plaintext fora do JSON esperado) vira status legível, sem rejeição sem tratamento nem estado
// gravado — e o erro de uma sessão não aparece na tela de outra (P148).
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
const UNREADABLE = "Received an answer, but couldn't read it.";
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

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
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

async function tryManualIp(): Promise<void> {
  $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';
  $('#manual-connect').click();
  await settle();
}

function expectUntouched(): void {
  expect(stored()).toEqual(SESSION);
  expect($('#vault-view').hidden).toBe(true);
  expect($('#vault-list').children).toHaveLength(0);
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  // No jsdom o `import.meta.url` não é `file:`; o caminho sai do `__dirname`.
  const html = readFileSync(resolve(__dirname, '../../entrypoints/popup/index.html'), 'utf8');
  document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
  decrypt.mockReset();
  decrypt.mockResolvedValue(enc(JSON.stringify(ENTRIES)));
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // @ts-expect-error -- só existe em teste
  delete globalThis.chrome;
});

describe('resposta malformada da rede local (P154)', () => {
  it('controle: o blob válido continua virando o cofre', async () => {
    await openPopup(SESSION);
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt.mock.calls[0][1]).toEqual(hexToBytes(SESSION.ephemeralPrivateKeyHex));
    expect(stored()).toMatchObject({ status: 'received', entries: ENTRIES });
    expect($('#vault-list').textContent).toContain('maria');
  });

  it('IP manual: blob que não decifra mostra o status e não grava nem mostra o cofre', async () => {
    await openPopup(SESSION);
    decrypt.mockRejectedValueOnce(new Error('bad ciphertext'));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: plaintext que não é JSON mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(enc('not json'));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: JSON válido que não é a lista de entradas mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(enc('{"not":"a list"}'));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: blob que não é base64 mostra o status e não grava', async () => {
    await openPopup(SESSION);
    fetchMock.mockResolvedValueOnce(okBlob('@@@not-base64@@@'));

    await tryManualIp();

    expect(decrypt).not.toHaveBeenCalled();
    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('buscar o celular: blob malformado troca o "procurando" pelo status de erro', async () => {
    await openPopup(SESSION);
    decrypt.mockRejectedValueOnce(new Error('bad ciphertext'));
    let calls = 0;
    fetchMock.mockImplementation(async () => (calls++ === 0 ? okBlob(BLOB_B64) : noBlob()));

    $('#find-button').click();
    await settle();

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('sessão trocada durante o decrypt: o erro da sessão antiga não aparece na tela nova', async () => {
    await openPopup(SESSION);
    let rejectDecrypt!: (error: Error) => void;
    decrypt.mockReturnValueOnce(
      new Promise<Uint8Array>((_, reject) => {
        rejectDecrypt = reject;
      }),
    );
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';
    $('#manual-connect').click();
    await settle();
    expect(decrypt).toHaveBeenCalledTimes(1);

    const fresh = await switchSession();
    const hint = $('#status-text').textContent;

    rejectDecrypt(new Error('bad ciphertext'));
    await settle();

    expect($('#status-text').textContent).toBe(hint);
    expect(stored()).toEqual(fresh);
    expect($('#vault-view').hidden).toBe(true);
    expect($('#vault-list').children).toHaveLength(0);
  });

  it('sessão ainda sendo criada durante o decrypt: o erro não escreve na tela vazia', async () => {
    await openPopup(SESSION);
    let rejectDecrypt!: (error: Error) => void;
    decrypt.mockReturnValueOnce(
      new Promise<Uint8Array>((_, reject) => {
        rejectDecrypt = reject;
      }),
    );
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    $<HTMLInputElement>('#manual-ip').value = '192.168.1.42';
    $('#manual-connect').click();
    await settle();
    expect(decrypt).toHaveBeenCalledTimes(1);

    const release = holdSessionWrites();
    $('#new-session-2').click();
    await settle();
    expect(stored()).toBeUndefined();

    rejectDecrypt(new Error('bad ciphertext'));
    await settle();
    expect($('#status-text').textContent).toBe('Trying 192.168.1.42...');

    release();
    await settle();
    const fresh = stored();
    expect(fresh).toMatchObject({ status: 'showingQr' });
    expect(fresh!.sessionId).not.toBe(SESSION.sessionId);
    expect($('#vault-view').hidden).toBe(true);
  });

  it('IP manual: lista com item nulo mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(enc('[null]'));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: lista com item sem os campos mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(enc('[{}]'));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: lista com campo de tipo errado mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(enc(JSON.stringify([{ ...ENTRIES[0], site: 1 }])));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('IP manual: lista com passkey malformada mostra o status e não grava', async () => {
    await openPopup(SESSION);
    decrypt.mockResolvedValueOnce(
      enc(JSON.stringify([{ ...ENTRIES[0], passkey: { rp_id: 'bank.com' } }])),
    );
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect($('#status-text').textContent).toBe(UNREADABLE);
    expectUntouched();
  });

  it('controle: payload do celular com campos extras e passkey nula vira o cofre', async () => {
    await openPopup(SESSION);
    const mobile = [
      {
        ...ENTRIES[0],
        profiles: ['Trabalho'],
        passkey: null,
        favorite: false,
        type: 'credential',
        created_at: 1,
        updated_at: 2,
      },
    ];
    decrypt.mockResolvedValueOnce(enc(JSON.stringify(mobile)));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect(stored()).toMatchObject({
      status: 'received',
      entries: [
        expect.objectContaining({
          id: '1',
          site: 'bank.com',
          url: '',
          username: 'maria',
          password: 'segredo-da-maria',
          notes: '',
          profiles: ['Trabalho'],
        }),
      ],
    });
    expect($('#vault-list').textContent).toContain('maria');
  });

  it('controle: payload do celular com passkey válida vira o cofre', async () => {
    await openPopup(SESSION);
    const passkey = {
      rp_id: 'bank.com',
      credential_id_b64: 'AAAA',
      user_handle_b64: 'BBBB',
      private_key_hex: '00'.repeat(32),
      sign_count: 0,
      created_at: 0,
    };
    decrypt.mockResolvedValueOnce(enc(JSON.stringify([{ ...ENTRIES[0], passkey }])));
    fetchMock.mockResolvedValueOnce(okBlob(BLOB_B64));

    await tryManualIp();

    expect(stored()).toMatchObject({ status: 'received', entries: [{ ...ENTRIES[0], passkey }] });
    expect($('#vault-list').textContent).toContain('maria');
  });
});
