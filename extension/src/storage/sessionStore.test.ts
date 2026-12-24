import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SESSION_TTL_MS } from '../session/qrPayload';
import type { SessionState } from '../session/sessionState';
import { expireStoredSession, loadActiveSession } from './sessionStore';

// P147: o prazo não pode depender só do alarme apagar a sessão.
const NOW = 1_000_000;
const SESSION: SessionState = {
  status: 'received',
  sessionId: 'aa',
  ephemeralPrivateKeyHex: '11',
  ephemeralPublicKeyHex: '0x22',
  expiresAt: NOW + 1,
  entries: [],
};

function stubStorage(stored?: SessionState) {
  const remove = vi.fn(async () => {});
  const set = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: async (key: string) => (stored ? { [key]: stored } : {}),
        set,
        remove,
      },
    },
  });
  return { remove, set };
}

afterEach(() => vi.unstubAllGlobals());

// P151: o popup pode gravar a sessão nova antes de o alarme da antiga chegar.
describe('expireStoredSession (P151)', () => {
  async function run(stored: SessionState | undefined, now: () => number = () => NOW) {
    const { remove } = stubStorage(stored);
    const rearm = vi.fn();
    await expireStoredSession(rearm, now);
    return { remove, rearm };
  }

  it('apaga a sessão que venceu', async () => {
    const { remove, rearm } = await run({ ...SESSION, expiresAt: NOW });

    expect(remove.mock.calls).toEqual([['truthid_vault_session']]);
    expect(rearm).not.toHaveBeenCalled();
  });

  // Uma sessão nunca tem mais que o TTL pela frente: se tem, o relógio foi atrasado.
  it('mantém até o TTL com 5 s de folga e apaga o que passa disso', async () => {
    const limit = NOW + SESSION_TTL_MS + 5_000;

    expect((await run({ ...SESSION, expiresAt: limit })).remove).not.toHaveBeenCalled();
    const over = await run({ ...SESSION, expiresAt: limit + 1 });
    expect(over.remove).toHaveBeenCalledTimes(1);
    expect(over.rearm).not.toHaveBeenCalled();
  });

  it('sem hora informada, o alarme usa o relógio', async () => {
    const expired = stubStorage({ ...SESSION, expiresAt: Date.now() - 1 });
    await expireStoredSession(vi.fn());
    expect(expired.remove).toHaveBeenCalledTimes(1);

    const valid = stubStorage({ ...SESSION, expiresAt: Date.now() + 60_000 });
    await expireStoredSession(vi.fn());
    expect(valid.remove).not.toHaveBeenCalled();
  });

  it('mantém a sessão ainda válida e rearma o alarme no prazo dela', async () => {
    const { remove, rearm } = await run({ ...SESSION, expiresAt: NOW + 180_000 });

    expect(remove).not.toHaveBeenCalled();
    expect(rearm.mock.calls).toEqual([[NOW + 180_000]]);
  });

  it('sem sessão não apaga nada (o popup pode estar gravando uma)', async () => {
    const { remove, rearm } = await run(undefined);

    expect(remove).not.toHaveBeenCalled();
    expect(rearm).not.toHaveBeenCalled();
  });

  it('sessão sem prazo legível é apagada', async () => {
    const { remove } = await run({ ...SESSION, expiresAt: undefined as unknown as number });

    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('se a leitura falha, apaga', async () => {
    const { remove } = stubStorage(SESSION);
    chrome.storage.session.get = (async () => {
      throw new Error('storage');
    }) as never;

    await expireStoredSession(vi.fn(), () => NOW);

    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('o relógio é lido depois do armazenamento', async () => {
    const { remove } = stubStorage(SESSION);
    let now = NOW;
    const get = chrome.storage.session.get;
    chrome.storage.session.get = (async (key: string) => {
      now = SESSION.expiresAt;
      return get(key);
    }) as never;

    await expireStoredSession(vi.fn(), () => now);

    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('loadActiveSession (P147)', () => {
  it('devolve a sessão dentro do prazo', async () => {
    stubStorage(SESSION);

    expect(await loadActiveSession(() => NOW)).toEqual(SESSION);
  });

  it('confere o prazo depois de ler: vencer durante a leitura também recusa', async () => {
    let clock = NOW;
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: async (key: string) => {
            clock = SESSION.expiresAt;
            return { [key]: SESSION };
          },
        },
      },
    });

    expect(await loadActiveSession(() => clock)).toBeNull();
  });

  it.each([
    ['no instante do vencimento', NOW],
    ['depois do vencimento', NOW - 1],
  ])('trata como ausente %s, sem apagar nem gravar', async (_, expiresAt) => {
    const { remove, set } = stubStorage({ ...SESSION, expiresAt });

    expect(await loadActiveSession(() => NOW)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('sem sessão, devolve null', async () => {
    stubStorage();

    expect(await loadActiveSession(() => NOW)).toBeNull();
  });

  it('sem hora informada, usa o relógio', async () => {
    stubStorage({ ...SESSION, expiresAt: Date.now() - 1 });

    expect(await loadActiveSession()).toBeNull();

    const valid = { ...SESSION, expiresAt: Date.now() + 60_000 };
    stubStorage(valid);

    expect(await loadActiveSession()).toEqual(valid);
  });

  // O alarme é a limpeza automática do armazenamento (a leitura não apaga).
  it('o alarme de expiração do background apaga só o que venceu e rearma o resto', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');

    expect(source).toMatch(
      /if \(alarm\.name === SESSION_EXPIRY_ALARM\) \{\s+void expireStoredSession\(\(when\) =>\s*chrome\.alarms\.create\(SESSION_EXPIRY_ALARM, \{ when \}\),?\s*\);/,
    );
    expect(source).not.toContain('clearSession(');
  });

  // `background.ts` só é importado por `backgroundListeners.test.ts` (com stub de
  // `chrome`/`defineBackground`); este teste confere o texto dos leitores.
  // A assinatura de passkey (P146) e os demais canais (P157) passam por módulos
  // próprios, cujo teste confere a fiação e a leitura com prazo.
  it('os canais que leem a sessão no background usam a leitura com prazo', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');

    const expected: Array<[string, string]> = [
      ['GET_MATCHING_ENTRIES_MESSAGE', 'respondMatchingEntries(loadActiveSession,'],
      ['GET_AUTOFILL_CREDENTIAL_MESSAGE', 'respondAutofillCredential(loadActiveSession,'],
      ['WEBAUTHN_FIND_PASSKEY_MESSAGE', 'respondFindPasskey(loadActiveSession,'],
    ];
    for (const [message, call] of expected) {
      const start = source.indexOf(`message?.type !== ${message}`);
      const listener = source.slice(start, source.indexOf('addListener(', start));

      expect(start, message).toBeGreaterThan(-1);
      expect(listener, message).toContain(call);
      expect(listener, message).not.toMatch(/\bloadSession\b/);
    }
    expect(source).not.toMatch(/await loadSession\(\)/);
  });
});
