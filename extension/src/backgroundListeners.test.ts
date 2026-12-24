import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE,
  AUTOFILL_MANUAL_FETCH_MESSAGE,
  AUTOFILL_SWEEP_MESSAGE,
  GET_AUTOFILL_CREDENTIAL_MESSAGE,
  GET_MATCHING_ENTRIES_MESSAGE,
  WEBAUTHN_CREATE_PASSKEY_MESSAGE,
  WEBAUTHN_FIND_PASSKEY_MESSAGE,
} from './autofill/messages';
import type { SessionState, VaultEntry } from './session/sessionState';

// P157: os outros testes não importam `background.ts` (ele registra listeners no
// `chrome` ao carregar). Aqui um stub de `chrome` e de `defineBackground` (auto-import
// do WXT) deixa importar o módulo e despachar como o navegador: todos os listeners
// recebem a mensagem, só o dono do tipo responde (`return true`) e `sendResponse` é
// chamado pelo handler dele. O módulo importa 33 arquivos; nenhum toca DOM/`chrome`
// fora de função (conferido no grafo).
type SendResponse = (response: unknown) => void;
type MessageListener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown;

const SESSION_KEY = 'truthid_vault_session';
const SESSION_ID = '0123456789abcdef0123456789abcdef';
const KEY_HEX = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const DEFAULT_SENDER = { url: 'https://bank.com/login' };

const listeners: MessageListener[] = [];
const sessionGet = vi.fn();
const sessionSet = vi.fn();
const networkInterfaces = vi.fn();
const permissionsContains = vi.fn();
const permissionsRequest = vi.fn();

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

function entry(id: string, site: string): VaultEntry {
  return {
    id,
    site,
    url: `https://${site}/login`,
    username: `user-${id}`,
    password: `pw-${id}`,
    notes: 'note-secret',
    profiles: ['profile-secret'],
    passkey: {
      rp_id: site,
      credential_id_b64: b64url(`cred-${id}`),
      user_handle_b64: b64url(`user-${id}`),
      private_key_hex: KEY_HEX,
      sign_count: 0,
      created_at: 1_700_000_000_000,
    },
  };
}

function session(entries: VaultEntry[]): SessionState {
  return {
    status: 'received',
    sessionId: SESSION_ID,
    ephemeralPrivateKeyHex: '01'.repeat(32),
    ephemeralPublicKeyHex: `02${'00'.repeat(32)}`,
    expiresAt: Date.now() + 60_000,
    entries,
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function dispatch(message: unknown, sendResponse: SendResponse, sender: unknown = DEFAULT_SENDER) {
  const results = listeners.map((listener) => listener(message, sender, sendResponse));
  const owners = results.flatMap((result, index) => (result === true ? [index] : []));
  await settle();
  return { owners, results };
}

beforeAll(async () => {
  vi.stubGlobal('defineBackground', (fn: () => void) => {
    fn();
  });
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
      session: { get: sessionGet, set: sessionSet, remove: vi.fn() },
    },
    alarms: {
      onAlarm: { addListener: vi.fn() },
      create: vi.fn(),
      clear: vi.fn(),
    },
    runtime: {
      onMessage: {
        addListener: (listener: MessageListener) => {
          listeners.push(listener);
        },
      },
      getURL: () => 'chrome-extension://test/',
    },
    tabs: { sendMessage: vi.fn() },
    permissions: { contains: permissionsContains, request: permissionsRequest },
    system: { network: { getNetworkInterfaces: networkInterfaces } },
  });
  await import('../entrypoints/background');
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  sessionGet.mockReset();
  sessionSet.mockReset();
  networkInterfaces.mockReset();
  permissionsContains.mockReset();
  permissionsRequest.mockReset();
});

describe('background: canais sem resposta quando a leitura/fetch falha (P157)', () => {
  it('GET_MATCHING_ENTRIES: leitura da sessão rejeita → responde { entries: [] } uma vez', async () => {
    sessionGet.mockRejectedValueOnce(new Error('storage'));
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: GET_MATCHING_ENTRIES_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ entries: [] }]]);
  });

  it('GET_MATCHING_ENTRIES: sessão ativa responde só os campos do autofill da página', async () => {
    sessionGet.mockResolvedValueOnce({ [SESSION_KEY]: session([entry('bank', 'bank.com')]) });
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: GET_MATCHING_ENTRIES_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([
      [
        {
          entries: [{ id: 'bank', site: 'bank.com', url: 'https://bank.com/login', username: 'user-bank' }],
        },
      ],
    ]);
  });

  it('WEBAUTHN_FIND_PASSKEY: leitura da sessão rejeita → responde { matches: [] } uma vez', async () => {
    sessionGet.mockRejectedValueOnce(new Error('storage'));
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: WEBAUTHN_FIND_PASSKEY_MESSAGE, hostname: 'bank.com' }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ matches: [] }]]);
  });

  it('WEBAUTHN_FIND_PASSKEY: sessão ativa responde a passkey que casa com o host e o pedido', async () => {
    sessionGet.mockResolvedValueOnce({ [SESSION_KEY]: session([entry('bank', 'bank.com')]) });
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: WEBAUTHN_FIND_PASSKEY_MESSAGE, hostname: 'bank.com' }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([
      [{ matches: [{ entryId: 'bank', rpId: 'bank.com', site: 'bank.com' }] }],
    ]);
  });

  it('AUTOFILL_SWEEP: getNetworkInterfaces lançando → responde { blob: null } uma vez', async () => {
    networkInterfaces.mockImplementationOnce(() => {
      throw new Error('network');
    });
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_SWEEP_MESSAGE, sessionId: SESSION_ID }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ blob: null }]]);
  });

  it('AUTOFILL_SWEEP: sem sessionId não responde nem mantém o canal', async () => {
    const failures: string[] = [];
    for (const message of [
      { type: AUTOFILL_SWEEP_MESSAGE },
      { type: AUTOFILL_SWEEP_MESSAGE, sessionId: '' },
    ]) {
      const sendResponse = vi.fn();
      const { owners } = await dispatch(message, sendResponse);
      if (owners.length !== 0 || sendResponse.mock.calls.length !== 0) failures.push(JSON.stringify(message));
    }
    expect(failures).toEqual([]);
  });

  it('tipo de mensagem desconhecido: nenhum listener responde nem mantém o canal', async () => {
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: 'outro' }, sendResponse);

    expect(owners).toEqual([]);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('AUTOFILL_MANUAL_FETCH: resposta da rede local chega como { blob } (caracterização)', async () => {
    const originalFetch = globalThis.fetch;
    const fetchStub = vi.fn(async () => ({ ok: true, json: async () => ({ blob: 'ZmFrZS1ibG9p' }) }));
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    try {
      const sendResponse = vi.fn();

      const { owners } = await dispatch(
        { type: AUTOFILL_MANUAL_FETCH_MESSAGE, host: '192.168.1.42', sessionId: SESSION_ID },
        sendResponse,
      );

      expect(owners).toHaveLength(1);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(sendResponse.mock.calls).toEqual([[{ blob: 'ZmFrZS1ibG9p' }]]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('GET_AUTOFILL_CREDENTIAL: leitura da sessão rejeita → responde { credential: null } uma vez', async () => {
    sessionGet.mockRejectedValueOnce(new Error('storage'));
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: GET_AUTOFILL_CREDENTIAL_MESSAGE, id: 'bank' }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ credential: null }]]);
  });

  it('GET_AUTOFILL_CREDENTIAL: sendResponse lançando é chamado uma vez só (sem segunda resposta)', async () => {
    sessionGet.mockResolvedValueOnce({ [SESSION_KEY]: session([entry('bank', 'bank.com')]) });
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    const { owners } = await dispatch({ type: GET_AUTOFILL_CREDENTIAL_MESSAGE, id: 'bank' }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: já concedida responde { granted: true } sem pedir', async () => {
    permissionsContains.mockResolvedValueOnce(true);
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ granted: true }]]);
    expect(permissionsContains).toHaveBeenCalledWith({ origins: ['http://*/*'] });
    expect(permissionsRequest).not.toHaveBeenCalled();
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: pede quando não concedida e responde a resposta do pedido', async () => {
    permissionsContains.mockResolvedValueOnce(false);
    permissionsRequest.mockResolvedValueOnce(true);
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['http://*/*'] });
    expect(sendResponse.mock.calls).toEqual([[{ granted: true }]]);
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: pedido negado responde { granted: false } uma vez', async () => {
    permissionsContains.mockResolvedValueOnce(false);
    permissionsRequest.mockResolvedValueOnce(false);
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['http://*/*'] });
    expect(sendResponse.mock.calls).toEqual([[{ granted: false }]]);
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: pedido rejeitando → responde { granted: false } uma vez', async () => {
    permissionsContains.mockResolvedValueOnce(false);
    permissionsRequest.mockRejectedValueOnce(new Error('negado'));
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['http://*/*'] });
    expect(sendResponse.mock.calls).toEqual([[{ granted: false }]]);
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: contains rejeitando → responde { granted: false } uma vez', async () => {
    permissionsContains.mockRejectedValueOnce(new Error('perm'));
    const sendResponse = vi.fn();

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse.mock.calls).toEqual([[{ granted: false }]]);
  });

  it('AUTOFILL_ENSURE_HOST_PERMISSION: sendResponse lançando é chamado uma vez só', async () => {
    permissionsContains.mockResolvedValueOnce(true);
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    const { owners } = await dispatch({ type: AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE }, sendResponse);

    expect(owners).toHaveLength(1);
    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('WEBAUTHN_CREATE_PASSKEY: gera no background, grava a proposta na sessão e responde só a credencial pública', async () => {
    sessionGet.mockResolvedValueOnce({});
    const sendResponse = vi.fn();

    const { owners } = await dispatch(
      { type: WEBAUTHN_CREATE_PASSKEY_MESSAGE, rpId: 'bank.com', userName: 'ana', challenge: [1, 2, 3] },
      sendResponse,
    );

    expect(owners).toHaveLength(1);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    const resposta = sendResponse.mock.calls[0][0] as Record<string, unknown>;
    expect(resposta.ok).toBe(true);
    expect(Object.keys(resposta).sort()).toEqual(['attestationObject', 'clientDataJSON', 'credentialIdB64', 'ok']);
    expect(JSON.stringify(resposta)).not.toMatch(/private|user_handle|userHandle|passkey/i);

    // A proposta gravada na fila carrega a passkey completa (chave privada inclusive),
    // e a pública bate com a resposta ao site.
    expect(sessionSet).toHaveBeenCalledTimes(1);
    const gravado = sessionSet.mock.calls[0][0] as {
      truthid_pending_vault_edits: Array<{ passkey: Record<string, unknown> }>;
    };
    const [proposta] = gravado.truthid_pending_vault_edits;
    expect(proposta.passkey.private_key_hex).toMatch(/^[0-9a-f]{64}$/);
    expect(proposta.passkey.credential_id_b64).toBe(resposta.credentialIdB64);
    expect(proposta.passkey.rp_id).toBe('bank.com');
  });

  it('WEBAUTHN_CREATE_PASSKEY: sender sem contexto seguro responde { ok: false } uma vez, sem gravar', async () => {
    const sendResponse = vi.fn();
    const { owners } = await dispatch(
      { type: WEBAUTHN_CREATE_PASSKEY_MESSAGE, rpId: 'bank.com', userName: 'ana', challenge: [1] },
      sendResponse,
      { url: 'http://bank.com/login' },
    );
    expect(owners).toHaveLength(1);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls[0]).toStrictEqual([{ ok: false }]);
    expect(sessionSet).not.toHaveBeenCalled();
  });
});
