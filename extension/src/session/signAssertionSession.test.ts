import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  PasskeySender,
  SignAssertionMessage,
  SignAssertionResult,
} from '../webauthnRequest';
import type { SessionState, VaultEntry } from './sessionState';
import { createSignAssertionSession, respondSignAssertion, type SignAssertionSession } from './signAssertionSession';
import { loadActiveSession } from '../storage/sessionStore';

// P146: a assinatura de passkey lê e regrava a sessão do cofre. Dois pedidos simultâneos
// não podem partir do mesmo retrato (o último apagaria o `sign_count` do outro), e a
// gravação não pode desfazer `clearSession`, sessão nova nem vencimento no meio.
const NOW = 1_000_000;
const KEY_HEX = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const CHALLENGE = Array.from({ length: 32 }, (_, i) => i + 1);
const STORAGE_KEY = 'truthid_vault_session';

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

function passkeyEntry(id: string, rpId: string, signCount = 0): VaultEntry {
  return {
    id,
    site: rpId,
    url: '',
    username: '',
    password: '',
    notes: '',
    profiles: [],
    passkey: {
      rp_id: rpId,
      credential_id_b64: b64url(`cred-${id}`),
      user_handle_b64: b64url(`user-${id}`),
      private_key_hex: KEY_HEX,
      sign_count: signCount,
      created_at: 1_700_000_000_000,
    },
  };
}

const BANK = passkeyEntry('bank', 'bank.com');
const EVIL = passkeyEntry('evil', 'evil.com');
const SENDER: PasskeySender = { url: 'https://bank.com/login' };
const EVIL_SENDER: PasskeySender = { url: 'https://evil.com/login' };

function signMessage(entryId = 'bank'): SignAssertionMessage {
  return { entryId, challenge: CHALLENGE };
}

function session(entries: VaultEntry[], overrides: Partial<SessionState> = {}): SessionState {
  return {
    status: 'received',
    sessionId: 'aa'.repeat(16),
    ephemeralPrivateKeyHex: '01'.repeat(32),
    ephemeralPublicKeyHex: `02${'00'.repeat(32)}`,
    expiresAt: NOW + 60_000,
    entries,
    ...overrides,
  };
}

function responseSignCount(response: SignAssertionResult): number {
  if (!response.ok) throw new Error('esperava assinatura');
  const view = new DataView(Uint8Array.from(response.authenticatorData).buffer);
  return view.getUint32(33, false);
}

function signCountOf(state: SessionState | null, entryId: string): number | undefined {
  return state?.entries?.find((entry) => entry.id === entryId)?.passkey?.sign_count;
}

/** Leitura e gravação com um microtask no meio, como o `chrome.storage` assíncrono. */
function delayedStorage(initial: SessionState) {
  let stored = initial;
  const saveSession = vi.fn(async (state: SessionState) => {
    await Promise.resolve();
    stored = state;
  });
  const loadActiveSession = async (): Promise<SessionState | null> => {
    const snapshot = stored;
    await Promise.resolve();
    return snapshot;
  };
  return { loadActiveSession, saveSession, stored: () => stored };
}

afterEach(() => vi.unstubAllGlobals());

describe('createSignAssertionSession: pedidos simultâneos (P146)', () => {
  it('duas assinaturas simultâneas da mesma passkey recebem sign_count em sequência', async () => {
    const storage = delayedStorage(session([BANK]));
    const signWithSession = createSignAssertionSession(storage);

    const [first, second] = await Promise.all([
      signWithSession(signMessage(), SENDER),
      signWithSession(signMessage(), SENDER),
    ]);

    expect([responseSignCount(first), responseSignCount(second)]).toEqual([1, 2]);
    expect(signCountOf(storage.stored(), 'bank')).toBe(2);
    expect(storage.saveSession).toHaveBeenCalledTimes(2);
  });

  it('duas passkeys diferentes assinadas ao mesmo tempo preservam os dois incrementos', async () => {
    const storage = delayedStorage(session([BANK, EVIL]));
    const signWithSession = createSignAssertionSession(storage);

    const [first, second] = await Promise.all([
      signWithSession(signMessage('bank'), SENDER),
      signWithSession(signMessage('evil'), EVIL_SENDER),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(signCountOf(storage.stored(), 'bank')).toBe(1);
    expect(signCountOf(storage.stored(), 'evil')).toBe(1);
  });
});

describe('createSignAssertionSession: sessão muda entre assinar e gravar (P146)', () => {
  async function secondRead(second: SessionState | null) {
    let reads = 0;
    const saveSession = vi.fn(async (_state: SessionState) => {});
    const signWithSession = createSignAssertionSession({
      loadActiveSession: async () => {
        reads += 1;
        return reads === 1 ? session([BANK]) : second;
      },
      saveSession,
    });
    const result = await signWithSession(signMessage(), SENDER);
    return { result, saveSession };
  }

  it('sem sessão ativa na 1ª leitura: recusa sem gravar', async () => {
    const saveSession = vi.fn(async (_state: SessionState) => {});
    const signWithSession = createSignAssertionSession({
      loadActiveSession: async () => null,
      saveSession,
    });

    const result = await signWithSession(signMessage(), SENDER);

    expect(result).toEqual({ ok: false, error: 'not-found' });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('sessão apagada: recusa e não regrava', async () => {
    const { result, saveSession } = await secondRead(null);

    expect(result).toEqual({ ok: false, error: 'not-found' });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('sessão nova: recusa e não grava por cima', async () => {
    const newSession = session([passkeyEntry('bank', 'bank.com', 7)], {
      sessionId: 'bb'.repeat(16),
    });
    const { result, saveSession } = await secondRead(newSession);

    expect(result).toEqual({ ok: false, error: 'not-found' });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('a gravação parte da 2ª leitura, não do retrato da 1ª', async () => {
    let reads = 0;
    const first = session([BANK], { expiresAt: NOW + 60_000 });
    const second = { ...first, expiresAt: NOW + 30_000 };
    const saveSession = vi.fn(async (_state: SessionState) => {});
    const signWithSession = createSignAssertionSession({
      loadActiveSession: async () => {
        reads += 1;
        return reads === 1 ? first : second;
      },
      saveSession,
    });

    const result = await signWithSession(signMessage(), SENDER);

    expect(result.ok).toBe(true);
    expect(saveSession).toHaveBeenCalledTimes(1);
    const saved = saveSession.mock.calls[0][0];
    expect(saved.expiresAt).toBe(second.expiresAt);
    expect(saved.entries?.[0].passkey?.sign_count).toBe(1);
  });

  it('sessão venceu entre a leitura e a gravação: recusa e não regrava', async () => {
    let stored: SessionState | null = session([BANK]);
    let clock = NOW;
    let reads = 0;
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: async (key: string) => {
            reads += 1;
            // A 2ª leitura já vê o relógio no instante do vencimento.
            if (reads === 2) clock = NOW + 60_000;
            return stored ? { [key]: stored } : {};
          },
          set: async (values: Record<string, unknown>) => {
            stored = values[STORAGE_KEY] as SessionState;
          },
        },
      },
    });
    const saveSession = vi.fn(async (state: SessionState) => {
      stored = state;
    });
    const signWithSession = createSignAssertionSession({
      loadActiveSession: () => loadActiveSession(() => clock),
      saveSession,
    });

    const result = await signWithSession(signMessage(), SENDER);

    expect(result).toEqual({ ok: false, error: 'not-found' });
    expect(saveSession).not.toHaveBeenCalled();
    expect(signCountOf(stored, 'bank')).toBe(0);
  });

  it('pedido recusado pela origem não relê nem grava', async () => {
    let reads = 0;
    const saveSession = vi.fn(async (_state: SessionState) => {});
    const signWithSession = createSignAssertionSession({
      loadActiveSession: async () => {
        reads += 1;
        return session([BANK]);
      },
      saveSession,
    });

    const result = await signWithSession(signMessage(), { url: 'https://evil.com/' });

    expect(result).toEqual({ ok: false, error: 'not-found' });
    expect(reads).toBe(1);
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('pedido que falha não trava a fila', async () => {
    let loads = 0;
    const saveSession = vi.fn(async (_state: SessionState) => {});
    const signWithSession = createSignAssertionSession({
      loadActiveSession: async () => {
        loads += 1;
        if (loads === 1) throw new Error('storage');
        return session([BANK]);
      },
      saveSession,
    });

    const results = await Promise.allSettled([
      signWithSession(signMessage(), SENDER),
      signWithSession(signMessage(), SENDER),
    ]);

    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('fulfilled');
    if (results[1].status === 'fulfilled') expect(results[1].value.ok).toBe(true);
    expect(saveSession).toHaveBeenCalledTimes(1);
  });
});

// `background.ts` só é importado por `backgroundListeners.test.ts` (com stub de
// `chrome`/`defineBackground`); este teste lê o texto da fiação.
describe('createSignAssertionSession: fiação do background (P146)', () => {
  it('o listener de assinatura passa pelo módulo, que é quem grava a sessão', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');

    expect(source).toMatch(
      /const signWithSession = createSignAssertionSession\(\{\s*loadActiveSession,\s*saveSession,?\s*\}\);/,
    );
    const start = source.indexOf('if (message?.type !== WEBAUTHN_SIGN_ASSERTION_MESSAGE) return;');
    expect(start).toBeGreaterThan(-1);
    const call = 'return respondSignAssertion(signWithSession, message, sender, sendResponse);';
    const end = source.indexOf(call, start);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end + call.length);
    expect(block).toContain(call);
    expect(block).not.toContain('loadActiveSession');
    expect(block).not.toContain('saveSession');
    expect(block).not.toContain('return true;');
  });
});

describe('respondSignAssertion (P156)', () => {
  const SIGNED: SignAssertionResult = {
    ok: true,
    credentialIdB64: 'Y3JlZA',
    userHandleB64: 'dXNlcg',
    authenticatorData: [1],
    clientDataJSON: '{}',
    signatureDer: [2],
  };

  it('sucesso: sendResponse uma vez com o resultado e retorna true', async () => {
    const sign = vi.fn(async () => SIGNED);
    const sendResponse = vi.fn();

    expect(respondSignAssertion(sign, signMessage(), SENDER, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls).toEqual([[SIGNED]]);
  });

  it('rejeição do sign: sendResponse uma vez com not-found e retorna true', async () => {
    const sign = vi.fn(async (): Promise<SignAssertionResult> => {
      throw new Error('storage');
    });
    const sendResponse = vi.fn();

    expect(respondSignAssertion(sign, signMessage(), SENDER, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls).toEqual([[{ ok: false, error: 'not-found' }]]);
  });

  it('lançamento síncrono do sign: sendResponse uma vez com not-found e retorna true', async () => {
    const sign = (() => {
      throw new Error('sync');
    }) as unknown as SignAssertionSession;
    const sendResponse = vi.fn();

    expect(respondSignAssertion(sign, signMessage(), SENDER, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls).toEqual([[{ ok: false, error: 'not-found' }]]);
  });

  it('sendResponse lança no sucesso: chamado uma vez só, sem propagar nem chamar de novo', async () => {
    const sign = vi.fn(async () => SIGNED);
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(respondSignAssertion(sign, signMessage(), SENDER, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendResponse.mock.calls).toEqual([[SIGNED]]);
  });
});
