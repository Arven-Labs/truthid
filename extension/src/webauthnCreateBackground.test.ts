import { describe, expect, it, vi } from 'vitest';
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import {
  DEFAULT_QUEUE_LIMITS,
  MAX_IN_FLIGHT,
  MAX_IN_FLIGHT_PER_TAB,
  QueueFullError,
  createInFlightGate,
  type InFlightGate,
} from './vaultEdit/queueLimits';
import {
  ENQUEUE_DEADLINE_MS,
  type AddOptions,
  type ContentProposal,
  type EnqueueSender,
} from './vaultEdit/contentProposal';
import { handleCreatePasskey, respondCreatePasskey } from './webauthnRequest';
import type { CreatedPasskey } from './webauthn';
import { MAX_USERNAME_CHARS, type CreatePasskeyMessage } from './webauthnCreateProtocol';

// P132 (Sessão 332): o background gera a passkey do `create()` a partir do
// pedido do bridge, com origem/rpId/userName/challenge validados pelo `sender.url`,
// grava a proposta na fila e responde só a credencial pública.

const NOW = 1_000_000;
const SENDER: EnqueueSender = { url: 'https://bank.com/login', tab: { id: 7 } };

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

function fakeCreated(over: Partial<CreatedPasskey> = {}): CreatedPasskey {
  return {
    privateKeyHex: 'ab'.repeat(32),
    credentialIdB64: b64url('cred-123'),
    userHandleB64: b64url('user-123'),
    clientDataJSON: JSON.stringify({ type: 'webauthn.create', challenge: 'AQID', origin: 'https://bank.com' }),
    attestationObject: Uint8Array.from([1, 2, 3, 4]),
    signCount: 0,
    createdAt: 1_700_000_000,
    ...over,
  };
}

function msg(over: Record<string, unknown> = {}): CreatePasskeyMessage {
  return {
    type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
    rpId: 'bank.com',
    userName: 'ana',
    challenge: [1, 2, 3],
    ...over,
  } as CreatePasskeyMessage;
}

type CreateFn = (params: { rpId: string; challenge: Uint8Array; origin: string }) => CreatedPasskey;

function montar(over: { create?: CreateFn } = {}) {
  const create = vi.fn<CreateFn>(over.create ?? ((_params) => fakeCreated()));
  const add = vi.fn(async (_proposal: ContentProposal, _options?: AddOptions) => undefined);
  const gate = createInFlightGate({ max: MAX_IN_FLIGHT, maxPerKey: MAX_IN_FLIGHT_PER_TAB });
  const rodar = (m: CreatePasskeyMessage | undefined = msg(), g: InFlightGate = gate) =>
    handleCreatePasskey(m, SENDER, add, g, () => NOW, create);
  const rodarDe = (m: CreatePasskeyMessage | undefined, sender: EnqueueSender | undefined, g: InFlightGate = gate) =>
    handleCreatePasskey(m, sender, add, g, () => NOW, create);
  return { create, add, gate, rodar, rodarDe };
}

describe('handleCreatePasskey: caminho aceito', () => {
  it('gera, grava na fila com prazo e tetos e responde só a credencial pública (sem chave privada)', async () => {
    const { create, add, rodar } = montar();
    const resposta = await rodar();
    expect(create).toHaveBeenCalledTimes(1);
    const params = create.mock.calls[0][0];
    expect(params.rpId).toBe('bank.com');
    expect(params.origin).toBe('https://bank.com');
    expect(params.challenge).toBeInstanceOf(Uint8Array);
    expect(Array.from(params.challenge)).toEqual([1, 2, 3]);

    expect(add).toHaveBeenCalledTimes(1);
    const proposta = add.mock.calls[0][0];
    expect(proposta).toStrictEqual({
      site: 'bank.com',
      url: 'https://bank.com',
      username: 'ana',
      password: '',
      notes: '',
      passkey: {
        rp_id: 'bank.com',
        credential_id_b64: fakeCreated().credentialIdB64,
        user_handle_b64: fakeCreated().userHandleB64,
        private_key_hex: fakeCreated().privateKeyHex,
        sign_count: 0,
        created_at: fakeCreated().createdAt,
      },
    });
    expect(Object.keys(proposta.passkey ?? {}).sort()).toEqual(
      ['created_at', 'credential_id_b64', 'private_key_hex', 'rp_id', 'sign_count', 'user_handle_b64'],
    );
    expect(add.mock.calls[0][1]).toStrictEqual({
      notAfterMs: NOW + ENQUEUE_DEADLINE_MS,
      limits: DEFAULT_QUEUE_LIMITS,
    });

    expect(resposta).toStrictEqual({
      ok: true,
      credentialIdB64: fakeCreated().credentialIdB64,
      clientDataJSON: fakeCreated().clientDataJSON,
      attestationObject: [1, 2, 3, 4],
    });
    expect(Object.keys(resposta).sort()).toEqual(['attestationObject', 'clientDataJSON', 'credentialIdB64', 'ok']);
    expect(JSON.stringify(resposta)).not.toMatch(/private|user_handle|userHandle|passkey/i);
    expect((resposta as { attestationObject: unknown }).attestationObject).toEqual([1, 2, 3, 4]);
  });

  it('rpId ausente usa o host da aba; userName ausente/nulo vira string vazia', async () => {
    const casos: Array<[string, Record<string, unknown>, string, string]> = [
      ['rpId ausente', { rpId: undefined }, 'bank.com', 'ana'],
      ['rpId nulo', { rpId: null }, 'bank.com', 'ana'],
      ['userName ausente', { userName: undefined }, 'bank.com', ''],
      ['userName nulo', { userName: null }, 'bank.com', ''],
      ['rpId ausente e userName ausente', { rpId: undefined, userName: undefined }, 'bank.com', ''],
    ];
    const errados: string[] = [];
    for (const [nome, over, rpId, userName] of casos) {
      const { create, add, rodar } = montar();
      const r = await rodar(msg(over));
      if (!r.ok) {
        errados.push(`${nome}: resposta ${JSON.stringify(r)}`);
        continue;
      }
      if (create.mock.calls[0]?.[0].rpId !== rpId) errados.push(`${nome}: rpId ${create.mock.calls[0]?.[0].rpId}`);
      if (add.mock.calls[0]?.[0].username !== userName) errados.push(`${nome}: username ${add.mock.calls[0]?.[0].username}`);
    }
    expect(errados).toEqual([]);
  });

  it('casos aceitos de host: domínio pai, localhost http/https, Uint8Array/1024/[] de challenge, FQDN', async () => {
    const casos: Array<[string, EnqueueSender, Record<string, unknown>]> = [
      ['domínio pai', { url: 'https://login.bank.com/signup', tab: { id: 1 } }, { rpId: 'bank.com' }],
      ['localhost http', { url: 'http://localhost:3000/signup', tab: { id: 1 } }, { rpId: 'localhost' }],
      ['localhost https', { url: 'https://localhost/signup', tab: { id: 1 } }, { rpId: 'localhost' }],
      ['Uint8Array', SENDER, { challenge: Uint8Array.from([9, 8]) }],
      ['challenge vazio', SENDER, { challenge: [] }],
      ['challenge no teto', SENDER, { challenge: new Array(1024).fill(0) }],
      ['FQDN com ponto', { url: 'https://bank.com./x', tab: { id: 1 } }, { rpId: 'bank.com.' }],
    ];
    const errados: string[] = [];
    for (const [nome, sender, over] of casos) {
      const { create, add, rodar, rodarDe } = montar();
      const r = sender === SENDER ? await rodar(msg(over)) : await rodarDe(msg(over), sender);
      if (!r.ok) {
        errados.push(`${nome}: ${JSON.stringify(r)}`);
        continue;
      }
      if (create.mock.calls.length !== 1 || add.mock.calls.length !== 1) errados.push(`${nome}: não gerou/gravou`);
    }
    expect(errados).toEqual([]);
  });

  it('origin/url/site do corpo são ignorados; usam a aba', async () => {
    const { create, add, rodar } = montar();
    const r = await rodar(msg({ origin: 'https://evil.com', url: 'https://evil.com', site: 'evil.com' }));
    expect(r.ok).toBe(true);
    expect(create.mock.calls[0][0].origin).toBe('https://bank.com');
    expect(add.mock.calls[0][0]).toMatchObject({ site: 'bank.com', url: 'https://bank.com' });
  });

  it('userName no teto do protocolo passa na checagem inicial e a fila recusa depois (create chamado, ok:false)', async () => {
    const { create, add, rodar } = montar();
    const r = await rodar(msg({ userName: 'a'.repeat(MAX_USERNAME_CHARS) }));
    expect(r).toEqual({ ok: false });
    expect(create).toHaveBeenCalledTimes(1);
    expect(add).not.toHaveBeenCalled();
  });
});

describe('handleCreatePasskey: recusas não geram nem gravam', () => {
  it('sender/rpId/userName/challenge fora da regra: { ok:false }, create e add não chamados', async () => {
    const esparso = new Array(3);
    esparso[0] = 1;
    esparso[2] = 3;
    const casos: Array<[string, EnqueueSender | undefined, Record<string, unknown>]> = [
      ['sem sender', undefined, {}],
      ['sender sem url', {}, {}],
      ['sender url vazia', { url: '' }, {}],
      ['sender url inválida', { url: 'nao e url' }, {}],
      ['extensão', { url: 'chrome-extension://abc/popup.html' }, {}],
      ['file', { url: 'file:///etc/passwd' }, {}],
      ['http fora de localhost', { url: 'http://bank.com/x' }, {}],
      ['http 127.0.0.1', { url: 'http://127.0.0.1/x' }, { rpId: '127.0.0.1' }],
      ['http subdomínio localhost', { url: 'http://foo.localhost/x' }, { rpId: 'foo.localhost' }],
      ['rpId de outro site', SENDER, { rpId: 'evil.com' }],
      ['rpId maiúsculas', SENDER, { rpId: 'BANK.com' }],
      ['rpId TLD', SENDER, { rpId: 'com' }],
      ['rpId com porta', SENDER, { rpId: 'bank.com:443' }],
      ['rpId com espaço', SENDER, { rpId: ' bank.com' }],
      ['rpId vazio', SENDER, { rpId: '' }],
      ['rpId número', SENDER, { rpId: 1 }],
      ['rpId acima de 255', SENDER, { rpId: 'a'.repeat(256) }],
      ['rpId ponto inicial', SENDER, { rpId: '.bank.com' }],
      ['rpId dois pontos finais', SENDER, { rpId: 'bank.com..' }],
      ['userName número', SENDER, { userName: 123 }],
      ['userName objeto', SENDER, { userName: {} }],
      ['userName booleano', SENDER, { userName: true }],
      ['userName surrogate isolado', SENDER, { userName: 'a\ud800b' }],
      ['userName acima do teto', SENDER, { userName: 'a'.repeat(MAX_USERNAME_CHARS + 1) }],
      ['challenge ausente', SENDER, { challenge: undefined }],
      ['challenge nulo', SENDER, { challenge: null }],
      ['challenge string', SENDER, { challenge: 'AQID' }],
      ['challenge objeto', SENDER, { challenge: {} }],
      ['challenge 256', SENDER, { challenge: [256] }],
      ['challenge -1', SENDER, { challenge: [-1] }],
      ['challenge 1.5', SENDER, { challenge: [1.5] }],
      ['challenge NaN', SENDER, { challenge: [Number.NaN] }],
      ['challenge string em array', SENDER, { challenge: ['1'] }],
      ['challenge esparso', SENDER, { challenge: esparso }],
      ['challenge Uint8Array acima do teto', SENDER, { challenge: new Uint8Array(1025) }],
      ['challenge Uint16Array', SENDER, { challenge: new Uint16Array([1]) }],
    ];
    const errados: string[] = [];
    for (const [nome, sender, over] of casos) {
      const { create, add, rodarDe } = montar();
      const r = await rodarDe(msg(over), sender);
      if (r.ok) errados.push(`${nome}: resposta ok`);
      if (create.mock.calls.length !== 0) errados.push(`${nome}: create chamado`);
      if (add.mock.calls.length !== 0) errados.push(`${nome}: add chamado`);
    }
    expect(errados).toEqual([]);
  });
});

describe('handleCreatePasskey: gate, fila e erro', () => {
  it('gate cheio: recusa ANTES de gerar a chave e não grava; solto depois, gera', async () => {
    const create = vi.fn((): CreatedPasskey => fakeCreated());
    const add = vi.fn(async (_proposal: ContentProposal, _options?: AddOptions) => undefined);
    const gate = createInFlightGate({ max: 1, maxPerKey: 1 });
    const release = gate.tryEnter('tab:7');
    expect(release).not.toBeNull();
    const r1 = await handleCreatePasskey(msg(), SENDER, add, gate, () => NOW, create);
    expect(r1).toEqual({ ok: false });
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    release?.();
    const r2 = await handleCreatePasskey(msg(), SENDER, add, gate, () => NOW, create);
    expect(r2.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('gate que lança: handleCreatePasskey resolve { ok:false } direto, sem gerar nem gravar', async () => {
    const { create, add } = montar();
    const gateQueLanca: InFlightGate = {
      tryEnter: () => {
        throw new Error('gate');
      },
    };
    await expect(
      handleCreatePasskey(msg(), SENDER, add, gateQueLanca, () => NOW, create),
    ).resolves.toStrictEqual({ ok: false });
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('a vaga é solta depois de create que lança e de recusa na fila', async () => {
    const gate = createInFlightGate({ max: 1, maxPerKey: 1 });
    const addFalha = vi.fn(async () => {
      throw new QueueFullError();
    });
    const createThrows = vi.fn((): CreatedPasskey => {
      throw new Error('rng');
    });
    const r1 = await handleCreatePasskey(msg(), SENDER, addFalha, gate, () => NOW, createThrows);
    expect(r1).toEqual({ ok: false });
    expect(addFalha).not.toHaveBeenCalled();
    // create lançou, o gate foi solto: o próximo entra e cai na fila (QueueFull).
    const r2 = await handleCreatePasskey(msg(), SENDER, addFalha, gate, () => NOW, () => fakeCreated());
    expect(r2).toEqual({ ok: false });
    expect(addFalha).toHaveBeenCalledTimes(1);
    // A recusa da fila também soltou a vaga: o seguinte entra e grava.
    const addOk = vi.fn(async (_proposal: ContentProposal, _options?: AddOptions) => undefined);
    const r3 = await handleCreatePasskey(msg(), SENDER, addOk, gate, () => NOW, () => fakeCreated());
    expect(r3.ok).toBe(true);
    expect(addOk).toHaveBeenCalledTimes(1);
  });

  it('create que lança: { ok:false }, add não chamado, sem propagar', async () => {
    const { add, rodar } = montar({
      create: () => {
        throw new Error('rng');
      },
    });
    await expect(rodar()).resolves.toEqual({ ok: false });
    expect(add).not.toHaveBeenCalled();
  });

  it('add que rejeita (inclui QueueFullError): { ok:false }; QueueFullError não loga e falha comum loga texto fixo', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const erro of [new QueueFullError(), new Error('storage caiu')] as const) {
        const add = vi.fn(async () => {
          throw erro;
        });
        const gate = createInFlightGate({ max: 1, maxPerKey: 1 });
        const r = await handleCreatePasskey(
          msg(),
          SENDER,
          add as unknown as (proposal: ContentProposal, options?: AddOptions) => Promise<unknown>,
          gate,
          () => NOW,
          () => fakeCreated(),
        );
        expect(r).toEqual({ ok: false });
      }
      const logs = warn.mock.calls;
      expect(logs).toHaveLength(1);
      expect(logs[0]).toHaveLength(1);
      expect(String(logs[0][0])).toBe('TruthID: falha ao gravar uma proposta na fila (storage da sessão).');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('respondCreatePasskey (listener do background)', () => {
  it('sucesso: responde uma vez com a credencial pública; sendResponse que lança não propaga', async () => {
    const add = vi.fn(async (_proposal: ContentProposal, _options?: AddOptions) => undefined);
    const gate = createInFlightGate();
    const sendResponse = vi.fn();
    const ret = respondCreatePasskey(msg(), SENDER, sendResponse, add, gate, () => NOW);
    expect(ret).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ ok: true });
    expect(Object.keys(sendResponse.mock.calls[0][0]).sort()).toEqual(
      ['attestationObject', 'clientDataJSON', 'credentialIdB64', 'ok'],
    );

    const lanca = vi.fn(() => {
      throw new Error('porta fechada');
    });
    expect(() => respondCreatePasskey(msg(), SENDER, lanca as unknown as (r: unknown) => void, add, gate, () => NOW)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lanca).toHaveBeenCalledTimes(1);
  });

  it('gate que lança: fallback { ok:false } uma vez, sem rejeição solta', async () => {
    const add = vi.fn(async () => undefined);
    const gate: InFlightGate = {
      tryEnter: () => {
        throw new Error('gate');
      },
    };
    const sendResponse = vi.fn();
    expect(respondCreatePasskey(msg(), SENDER, sendResponse, add, gate, () => NOW)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls[0]).toStrictEqual([{ ok: false }]);
  });
});
