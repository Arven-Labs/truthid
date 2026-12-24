// @vitest-environment jsdom
// P132 (Sessão 332): fiação do entrypoint MAIN (`webauthn.content.ts`). O
// `navigator.credentials.create` interceptado só pede a passkey ao bridge e
// devolve a credencial pública; nunca gera chave nem posta `private_key_hex`.
// Falha, recusa ou entrada estranha cai no `create` nativo, sem rejeitar.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBAUTHN_CHANNEL } from './webauthnCreateProtocol';

type Listener = (event: { source: unknown; data: unknown }) => void;
let messageListeners: Listener[];
let posted: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
let reply: ((request: Record<string, unknown>) => Record<string, unknown> | null) | null;
let originalCreate: ReturnType<typeof vi.fn>;
let originalGet: ReturnType<typeof vi.fn>;
let randomUUID: ReturnType<typeof vi.fn>;
let postMessageMock: ReturnType<typeof vi.fn<(message: unknown, targetOrigin: string) => void>>;

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

function resposta(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: WEBAUTHN_CHANNEL,
    direction: 'response',
    action: 'create',
    requestId: 'req-1',
    result: 'created',
    credentialIdB64: b64url('cred'),
    clientDataJSON: '{"type":"webauthn.create"}',
    attestationObject: [5, 6, 7],
    ...over,
  };
}

beforeAll(async () => {
  const definitions: Array<{ main: () => void }> = [];
  vi.stubGlobal('defineContentScript', (definition: { main: () => void }) => {
    definitions.push(definition);
    return definition;
  });

  originalCreate = vi.fn(async () => 'native-create');
  originalGet = vi.fn(async () => 'native-get');
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: { create: originalCreate, get: originalGet },
  });

  messageListeners = [];
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'message') messageListeners.push(listener as unknown as Listener);
  });
  vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener) => {
    if (type === 'message') {
      const fn = listener as unknown as Listener;
      messageListeners = messageListeners.filter((l) => l !== fn);
    }
  });

  posted = [];
  postMessageMock = vi.fn<(message: unknown, targetOrigin: string) => void>((message, targetOrigin) => {
    const request = message as Record<string, unknown>;
    posted.push({ message: request, targetOrigin });
    if (reply) {
      const respostaPronta = reply(request);
      if (respostaPronta) {
        queueMicrotask(() => {
          for (const listener of [...messageListeners]) listener({ source: window, data: respostaPronta });
        });
      }
    }
  });
  vi.spyOn(window, 'postMessage').mockImplementation((message: unknown, options?: unknown) =>
    postMessageMock(message, options as string),
  );

  randomUUID = vi.fn(() => 'req-1');
  Object.defineProperty(window.crypto, 'randomUUID', { configurable: true, value: randomUUID });

  await import('../entrypoints/webauthn.content');
  definitions[0].main();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  posted = [];
  messageListeners = [];
  reply = null;
  originalCreate.mockClear();
  originalGet.mockClear();
  randomUUID.mockClear();
  postMessageMock.mockClear();
  postMessageMock.mockImplementation((message: unknown, targetOrigin: string) => {
    const request = message as Record<string, unknown>;
    posted.push({ message: request, targetOrigin });
    if (reply) {
      const respostaPronta = reply(request);
      if (respostaPronta) {
        queueMicrotask(() => {
          for (const listener of [...messageListeners]) listener({ source: window, data: respostaPronta });
        });
      }
    }
  });
});

function criar(publicKey: Record<string, unknown> | undefined) {
  const options = publicKey === undefined ? {} : { publicKey };
  return navigator.credentials.create(options as never);
}

describe('webauthn.content.ts: create() pede a passkey ao background (P132)', () => {
  it('posta action create sem segredo e monta a resposta pública com os bytes certos', async () => {
    reply = (request) => resposta({ requestId: request.requestId });
    const saida = (await criar({
      challenge: Uint8Array.from([1, 2, 3]),
      rp: { id: 'bank.com' },
      user: { name: 'ana' },
    })) as unknown as Record<string, unknown>;

    expect(originalCreate).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(posted[0].targetOrigin).toBe(location.origin);
    expect(posted[0].message).toMatchObject({
      channel: WEBAUTHN_CHANNEL,
      direction: 'request',
      action: 'create',
      requestId: 'req-1',
      rpId: 'bank.com',
      userName: 'ana',
    });
    expect(Array.from(posted[0].message.challenge as Uint8Array)).toEqual([1, 2, 3]);
    expect(JSON.stringify(posted[0].message)).not.toMatch(/private|passkey|user_handle/i);

    expect(saida.id).toBe(b64url('cred'));
    expect(saida.type).toBe('public-key');
    expect(Object.prototype.toString.call(saida.rawId)).toBe('[object ArrayBuffer]');
    expect(Array.from(new Uint8Array(saida.rawId as ArrayBuffer))).toEqual(Array.from(Buffer.from('cred')));
    const response = saida.response as { clientDataJSON: ArrayBuffer; attestationObject: ArrayBuffer };
    expect(Object.prototype.toString.call(response.clientDataJSON)).toBe('[object ArrayBuffer]');
    expect(Object.prototype.toString.call(response.attestationObject)).toBe('[object ArrayBuffer]');
    expect(new TextDecoder().decode(response.clientDataJSON)).toBe('{"type":"webauthn.create"}');
    expect(Array.from(new Uint8Array(response.attestationObject))).toEqual([5, 6, 7]);
    expect((saida.getClientExtensionResults as () => unknown)()).toEqual({});
  });

  it('rp.id e user.name ausentes: encaminha undefined para o background decidir o padrão', async () => {
    reply = (request) => resposta({ requestId: request.requestId });
    await criar({ challenge: Uint8Array.from([1]) });
    expect(posted[0].message.rpId).toBeUndefined();
    expect(posted[0].message.userName).toBeUndefined();
  });

  it('resposta refused cai no create nativo e devolve o resultado dele', async () => {
    reply = (request) => resposta({ requestId: request.requestId, result: 'refused' });
    const options = { publicKey: { challenge: Uint8Array.from([1]), rp: { id: 'bank.com' } } };
    const saida = await navigator.credentials.create(options as never);
    expect(saida).toBe('native-create');
    expect(originalCreate).toHaveBeenCalledTimes(1);
    expect(originalCreate.mock.calls[0][0]).toBe(options);
  });

  it('create nativo que lança síncrono depois da recusa: é chamado UMA vez e a rejeição propaga', async () => {
    reply = (request) => resposta({ requestId: request.requestId, result: 'refused' });
    originalCreate.mockImplementationOnce(() => {
      throw new Error('native boom');
    });
    const options = { publicKey: { challenge: Uint8Array.from([1]), rp: { id: 'bank.com' } } };
    await expect(navigator.credentials.create(options as never)).rejects.toThrow('native boom');
    expect(originalCreate).toHaveBeenCalledTimes(1);
  });

  it('sem resposta: só depois de CREATE_CONFIRMATION_TIMEOUT_MS (5 s) cai no create nativo', async () => {
    vi.useFakeTimers();
    try {
      reply = null;
      let resolvida: unknown;
      let feita = false;
      const options = { publicKey: { challenge: Uint8Array.from([1]), rp: { id: 'bank.com' } } };
      const promessa = (navigator.credentials.create(options as never) as Promise<unknown>).then((valor) => {
        feita = true;
        resolvida = valor;
      });
      await vi.advanceTimersByTimeAsync(4999);
      expect(feita).toBe(false);
      expect(originalCreate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await promessa;
      expect(feita).toBe(true);
      expect(resolvida).toBe('native-create');
      expect(originalCreate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sem publicKey: chama o create nativo direto, sem pedir ao bridge', async () => {
    await expect(navigator.credentials.create({} as never)).resolves.toBe('native-create');
    expect(posted).toHaveLength(0);
  });

  it('postMessage lançando (origem opaca) cai no create nativo sem rejeitar', async () => {
    postMessageMock.mockImplementationOnce(() => {
      throw new SyntaxError('origem opaca');
    });
    const options = { publicKey: { challenge: Uint8Array.from([1]), rp: { id: 'bank.com' } } };
    await expect(navigator.credentials.create(options as never)).resolves.toBe('native-create');
    expect(originalCreate).toHaveBeenCalledTimes(1);
  });

  it('challenge inválido (não BufferSource) cai no create nativo sem rejeitar', async () => {
    const options = { publicKey: { challenge: null, rp: { id: 'bank.com' } } };
    await expect(navigator.credentials.create(options as never)).resolves.toBe('native-create');
    expect(posted).toHaveLength(0);
  });

  it('crypto.randomUUID lançando (contexto não seguro) cai no create nativo sem rejeitar', async () => {
    randomUUID.mockImplementationOnce(() => {
      throw new TypeError('randomUUID só em contexto seguro');
    });
    const options = { publicKey: { challenge: Uint8Array.from([1]), rp: { id: 'bank.com' } } };
    await expect(navigator.credentials.create(options as never)).resolves.toBe('native-create');
    expect(posted).toHaveLength(0);
  });
});
