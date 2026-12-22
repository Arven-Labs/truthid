import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionState } from '../session/sessionState';
import { loadActiveSession } from './sessionStore';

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

  // O alarme é a única limpeza automática do cofre (a leitura não apaga).
  it('o alarme de expiração do background apaga a sessão', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');

    expect(source).toMatch(
      /if \(alarm\.name === SESSION_EXPIRY_ALARM\) \{\s+void clearSession\(\);/,
    );
  });

  // `background.ts` não é importado por nenhum teste: confere o texto dos leitores.
  it('os quatro leitores do background usam a leitura com prazo', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');

    for (const message of [
      'GET_MATCHING_ENTRIES_MESSAGE',
      'GET_AUTOFILL_CREDENTIAL_MESSAGE',
      'WEBAUTHN_FIND_PASSKEY_MESSAGE',
      'WEBAUTHN_SIGN_ASSERTION_MESSAGE',
    ]) {
      const start = source.indexOf(`message?.type !== ${message}`);
      const listener = source.slice(start, source.indexOf('addListener(', start));

      expect(start, message).toBeGreaterThan(-1);
      expect(listener, message).toContain('await loadActiveSession()');
    }
    expect(source).not.toMatch(/await loadSession\(\)/);
  });
});
