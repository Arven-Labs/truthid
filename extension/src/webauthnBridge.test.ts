// @vitest-environment jsdom
// P132 (Sessão 332): fiação do entrypoint isolated (`webauthn-bridge.content.ts`).
// O pedido `action:'create'` do MAIN vira a mensagem de runtime ao background
// (só rpId/userName/challenge, com challenge em array); a resposta é repassada
// ao MAIN só com os campos públicos. O canal antigo `__truthid_vault_edit__`
// não é mais atendido.
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import { WEBAUTHN_CHANNEL } from './webauthnCreateProtocol';

let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
let sendMessage: ReturnType<typeof vi.fn>;
let posted: Array<{ message: Record<string, unknown>; targetOrigin: string }>;
let postMessageSpy: ReturnType<typeof vi.fn<(message: unknown, targetOrigin: string) => void>>;

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

const FIELDS = {
  credentialIdB64: b64url('cred'),
  clientDataJSON: '{"type":"webauthn.create"}',
  attestationObject: [1, 2, 3],
};

beforeAll(async () => {
  const definitions: Array<{ main: () => void }> = [];
  vi.stubGlobal('defineContentScript', (def: { main: () => void }) => {
    definitions.push(def);
    return def;
  });
  sendMessage = vi.fn();
  vi.stubGlobal('chrome', { runtime: { sendMessage } });

  vi.spyOn(window, 'addEventListener').mockImplementation((type, fn) => {
    if (type === 'message') listener = fn as unknown as (event: { source: unknown; data: unknown }) => void;
  });
  posted = [];
  postMessageSpy = vi.fn<(message: unknown, targetOrigin: string) => void>((message, targetOrigin) => {
    posted.push({ message: message as Record<string, unknown>, targetOrigin });
  });
  vi.spyOn(window, 'postMessage').mockImplementation((message: unknown, options?: unknown) =>
    postMessageSpy(message, options as string),
  );

  await import('../entrypoints/webauthn-bridge.content');
  definitions[0].main();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  sendMessage.mockReset();
  posted = [];
  postMessageSpy.mockClear();
  postMessageSpy.mockImplementation((message: unknown, targetOrigin: string) => {
    posted.push({ message: message as Record<string, unknown>, targetOrigin });
  });
});

function pedido(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: WEBAUTHN_CHANNEL,
    direction: 'request',
    action: 'create',
    requestId: 'r1',
    rpId: 'bank.com',
    userName: 'ana',
    challenge: Uint8Array.from([1, 2, 3]),
    ...over,
  };
}

async function despachar(data: unknown, source: unknown = window): Promise<void> {
  listener?.({ source, data });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('webauthn-bridge.content.ts: create (P132)', () => {
  it('repete ao background só type/rpId/userName/challenge[] e volta só os campos públicos ao MAIN', async () => {
    sendMessage.mockResolvedValueOnce({ ok: true, ...FIELDS, privateKeyHex: 'NAO_VAZA', userHandleB64: 'NAO_VAZA' });
    await despachar(pedido());

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const enviado = sendMessage.mock.calls[0][0] as Record<string, unknown>;
    expect(enviado).toStrictEqual({
      type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
      rpId: 'bank.com',
      userName: 'ana',
      challenge: [1, 2, 3],
    });
    expect(Array.isArray(enviado.challenge)).toBe(true);

    expect(posted).toHaveLength(1);
    expect(posted[0].targetOrigin).toBe(location.origin);
    expect(posted[0].message).toStrictEqual({
      channel: WEBAUTHN_CHANNEL,
      direction: 'response',
      action: 'create',
      requestId: 'r1',
      result: 'created',
      ...FIELDS,
    });
    expect(JSON.stringify(posted[0].message)).not.toMatch(/NAO_VAZA|private|user_handle|userHandle/);
  });

  it('o pedido de create não passa pelo canal de find/sign (sendMessage só uma vez, com o tipo create)', async () => {
    sendMessage.mockResolvedValueOnce({ ok: true, ...FIELDS });
    await despachar(pedido());
    const tipos = sendMessage.mock.calls.map((c) => (c[0] as { type?: string }).type);
    expect(tipos).toEqual([WEBAUTHN_CREATE_PASSKEY_MESSAGE]);
  });

  it('background recusando ou sendMessage lançando/rejeitando: volta refused com só o protocolo', async () => {
    const casos: Array<{ nome: string; setup: () => void }> = [
      { nome: 'ok false', setup: () => sendMessage.mockResolvedValueOnce({ ok: false }) },
      {
        nome: 'rejeita',
        setup: () => sendMessage.mockRejectedValueOnce(new Error('Extension context invalidated')),
      },
      {
        nome: 'lança síncrono',
        setup: () =>
          sendMessage.mockImplementationOnce(() => {
            throw new Error('Extension context invalidated');
          }),
      },
    ];
    const errados: string[] = [];
    for (const { nome, setup } of casos) {
      posted = [];
      sendMessage.mockReset();
      setup();
      await despachar(pedido());
      const esperado = {
        channel: WEBAUTHN_CHANNEL,
        direction: 'response',
        action: 'create',
        requestId: 'r1',
        result: 'refused',
      };
      if (!isDeepStrictEqual(posted[0]?.message, esperado)) errados.push(`${nome}: ${JSON.stringify(posted)}`);
    }
    expect(errados).toEqual([]);
  });

  it('challenge inválido: refused sem chamar o background', async () => {
    await despachar(pedido({ challenge: [256] }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(posted[0]?.message).toStrictEqual({
      channel: WEBAUTHN_CHANNEL,
      direction: 'response',
      action: 'create',
      requestId: 'r1',
      result: 'refused',
    });
  });

  it('ignora o canal antigo __truthid_vault_edit__, respostas e direções erradas', async () => {
    await despachar({ ...pedido(), channel: '__truthid_vault_edit__' });
    await despachar(pedido({ direction: 'response', result: 'created', ...FIELDS }));
    await despachar(pedido({ action: 'get' }), {});
    expect(sendMessage).not.toHaveBeenCalled();
    expect(posted).toHaveLength(0);
  });

  it('ipc do get continua indo para find (não é create)', async () => {
    sendMessage.mockResolvedValueOnce({ matches: [] });
    await despachar({
      channel: WEBAUTHN_CHANNEL,
      direction: 'request',
      requestId: 'r2',
      rpId: 'bank.com',
      origin: 'https://bank.com',
      challenge: Uint8Array.from([1]),
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      type: 'truthid-webauthn-find-passkey',
      hostname: 'bank.com',
    });
    expect(posted[0]?.message).toMatchObject({ direction: 'response', requestId: 'r2', result: 'no-match' });
  });

  it('postMessage lançando não gera rejeição sem tratamento', async () => {
    sendMessage.mockResolvedValueOnce({ ok: true, ...FIELDS });
    postMessageSpy.mockImplementationOnce(() => {
      throw new Error('janela sumiu');
    });
    await expect(despachar(pedido())).resolves.toBeUndefined();
  });
});
