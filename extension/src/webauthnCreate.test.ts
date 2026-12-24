import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import {
  CREATE_CONFIRMATION_TIMEOUT_MS,
  WEBAUTHN_CHANNEL,
  relayCreateRequest,
  requestCreatePasskey,
  type CreateRequestParams,
  type MessageEventLike,
  type WindowLike,
} from './webauthnCreate';
import {
  MAX_ATTESTATION_BYTES,
  MAX_CHALLENGE_BYTES,
  MAX_REQUEST_ID_LENGTH,
  MAX_RP_ID_LENGTH,
  parseCreateChallenge,
  publicCredentialFields,
} from './webauthnCreateProtocol';

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

const VALID_CREDENTIAL = {
  credentialIdB64: b64url('cred-123'),
  clientDataJSON: JSON.stringify({ type: 'webauthn.create', challenge: 'AQID', origin: 'https://bank.com' }),
  attestationObject: [1, 2, 3, 4],
};

describe('fronteira do MAIN/bridge: sem gerador de chave nem @noble (P132)', () => {
  const ler = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const importaGerador = (texto: string) =>
    /from\s+['"](?:[^'"]*\/)?webauthn(?:\.ts)?['"]|from\s+['"]@noble\//.test(texto);

  it('webauthn.content, webauthn-bridge.content e webauthnCreate não importam webauthn.ts/passkeyCreate/@noble', () => {
    const alvos = ['../entrypoints/webauthn.content.ts', '../entrypoints/webauthn-bridge.content.ts', './webauthnCreate.ts'];
    const errados = alvos.filter((rel) => importaGerador(ler(rel)));
    expect(errados).toEqual([]);
  });

  it('controle positivo: o mesmo padrão acusa os arquivos que de fato importam o gerador', () => {
    expect(importaGerador(ler('./webauthnRequest.ts'))).toBe(true);
    expect(importaGerador(ler('./webauthn.ts'))).toBe(true);
  });
});

describe('parseCreateChallenge (P132)', () => {
  it('aceita array denso de bytes, Uint8Array, vazio e o teto exato; preserva a ordem', () => {
    const casos: Array<[string, unknown, number[]]> = [
      ['array', [0, 1, 255], [0, 1, 255]],
      ['Uint8Array', Uint8Array.from([9, 8, 7]), [9, 8, 7]],
      ['vazio', [], []],
      ['teto', new Array(MAX_CHALLENGE_BYTES).fill(200), new Array(MAX_CHALLENGE_BYTES).fill(200)],
      ['Uint8Array no teto', new Uint8Array(MAX_CHALLENGE_BYTES).fill(1), new Array(MAX_CHALLENGE_BYTES).fill(1)],
    ];
    const errados = casos
      .filter(([, value, esperado]) => {
        const got = parseCreateChallenge(value);
        return got === null || JSON.stringify(got) !== JSON.stringify(esperado);
      })
      .map(([nome, , esperado]) => `${nome} (esperado ${esperado.length} bytes)`);
    expect(errados).toEqual([]);
  });

  it('recusa acima do teto, esparso, não-inteiro, fora de 0..255 e tipos não aceitos', () => {
    const esparso = new Array(3);
    esparso[0] = 1;
    esparso[2] = 3;
    const casos: Array<[string, unknown]> = [
      ['acima do teto', new Array(MAX_CHALLENGE_BYTES + 1).fill(0)],
      ['Uint8Array acima do teto', new Uint8Array(MAX_CHALLENGE_BYTES + 1)],
      ['esparso', esparso],
      ['256', [256]],
      ['-1', [-1]],
      ['1.5', [1.5]],
      ['NaN', [Number.NaN]],
      ['Infinity', [Infinity]],
      ['string', ['1']],
      ['null', [null]],
      ['objeto', [{}]],
      ['string no lugar de array', 'ABC'],
      ['objeto', {}],
      ['null', null],
      ['undefined', undefined],
      ['ArrayBuffer', new ArrayBuffer(3)],
      ['Uint16Array', new Uint16Array([1])],
      ['DataView', new DataView(new ArrayBuffer(1))],
    ];
    const aceitos = casos.filter(([, value]) => parseCreateChallenge(value) !== null).map(([nome]) => nome);
    expect(aceitos).toEqual([]);
  });

  it('não muta nem compartilha o array de entrada', () => {
    const entrada = [1, 2, 3];
    const saida = parseCreateChallenge(entrada);
    expect(saida).toEqual([1, 2, 3]);
    if (saida === null) return;
    entrada[0] = 9;
    expect(saida[0]).toBe(1);
  });
});

describe('publicCredentialFields (P132)', () => {
  it('aceita a credencial pública válida e devolve só os três campos, inclusive no teto exato', () => {
    const comExtras = { ...VALID_CREDENTIAL, ok: true, privateKeyHex: 'ab'.repeat(32), userHandleB64: 'x' };
    const out = publicCredentialFields(comExtras);
    expect(out).toStrictEqual(VALID_CREDENTIAL);
    expect(Object.keys(out ?? {}).sort()).toEqual(['attestationObject', 'clientDataJSON', 'credentialIdB64']);
    expect(publicCredentialFields({ ...VALID_CREDENTIAL, attestationObject: new Array(MAX_ATTESTATION_BYTES).fill(0) }))
      .not.toBeNull();
  });

  it('recusa campos ausentes, de tipo errado, base64url inválido e atestação acima do teto', () => {
    const sem = (key: keyof typeof VALID_CREDENTIAL): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...VALID_CREDENTIAL };
      delete copy[key];
      return copy;
    };
    const esparsa = new Array(3);
    esparsa[0] = 1;
    esparsa[2] = 3;
    const casos: Array<[string, Record<string, unknown>]> = [
      ['sem credentialIdB64', sem('credentialIdB64')],
      ['sem clientDataJSON', sem('clientDataJSON')],
      ['sem attestationObject', sem('attestationObject')],
      ['credentialIdB64 número', { ...VALID_CREDENTIAL, credentialIdB64: 1 }],
      ['credentialIdB64 vazio', { ...VALID_CREDENTIAL, credentialIdB64: '' }],
      ['credentialIdB64 não base64url', { ...VALID_CREDENTIAL, credentialIdB64: '!!!' }],
      ['credentialIdB64 padding inválido', { ...VALID_CREDENTIAL, credentialIdB64: 'AAAA==' }],
      ['clientDataJSON número', { ...VALID_CREDENTIAL, clientDataJSON: 1 }],
      ['clientDataJSON surrogate isolado', { ...VALID_CREDENTIAL, clientDataJSON: 'a\ud800b' }],
      ['attestationObject Uint8Array', { ...VALID_CREDENTIAL, attestationObject: new Uint8Array([1, 2, 3]) }],
      ['attestationObject string', { ...VALID_CREDENTIAL, attestationObject: 'AQID' }],
      ['attestationObject esparso', { ...VALID_CREDENTIAL, attestationObject: esparsa }],
      ['attestationObject byte 256', { ...VALID_CREDENTIAL, attestationObject: [1, 256] }],
      ['attestationObject byte -1', { ...VALID_CREDENTIAL, attestationObject: [-1] }],
      ['attestationObject byte 1.5', { ...VALID_CREDENTIAL, attestationObject: [1.5] }],
      ['attestationObject byte NaN', { ...VALID_CREDENTIAL, attestationObject: [Number.NaN] }],
      ['attestationObject acima do teto', { ...VALID_CREDENTIAL, attestationObject: new Array(MAX_ATTESTATION_BYTES + 1).fill(0) }],
    ];
    const aceitos = casos.filter(([, record]) => publicCredentialFields(record) !== null).map(([nome]) => nome);
    expect(aceitos).toEqual([]);
  });
});

const TIMEOUT = 5000;

function fakeWindow() {
  const listeners = new Set<(e: MessageEventLike) => void>();
  const posted: Array<{ message: Record<string, unknown>; targetOrigin: string }> = [];
  const win: WindowLike = {
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
    postMessage: (message, targetOrigin) => {
      posted.push({ message: message as Record<string, unknown>, targetOrigin });
      queueMicrotask(() => {
        for (const l of [...listeners]) l({ source: win, data: message });
      });
    },
  };
  const deliver = (data: unknown, source: unknown = win): void => {
    for (const l of [...listeners]) l({ source, data });
  };
  return { win, posted, deliver, listeners };
}

function resposta(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: WEBAUTHN_CHANNEL,
    direction: 'response',
    action: 'create',
    requestId: 'r1',
    result: 'created',
    ...VALID_CREDENTIAL,
    ...over,
  };
}

const PARAMS = { rpId: 'bank.com', userName: 'ana', challenge: Uint8Array.from([1, 2, 3]) };

async function iniciar(timeoutMs = TIMEOUT, params: CreateRequestParams = PARAMS) {
  const w = fakeWindow();
  const promessa = requestCreatePasskey(w.win, params, {
    requestId: 'r1',
    targetOrigin: 'https://bank.com',
    timeoutMs,
  });
  let resolvida: { valor: unknown; feito: boolean } = { valor: undefined, feito: false };
  void promessa.then((valor) => {
    resolvida = { valor, feito: true };
  });
  await vi.advanceTimersByTimeAsync(0);
  return { ...w, promessa, estado: () => resolvida };
}

describe('requestCreatePasskey (MAIN -> bridge, P132)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('posta pedido action create com rpId/userName/challenge e devolve a credencial pública convertida', async () => {
    const w = await iniciar();
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0].targetOrigin).toBe('https://bank.com');
    expect(w.posted[0].message).toMatchObject({
      channel: WEBAUTHN_CHANNEL,
      direction: 'request',
      action: 'create',
      requestId: 'r1',
      rpId: 'bank.com',
      userName: 'ana',
    });
    expect(w.posted[0].message.challenge).toBeInstanceOf(Uint8Array);
    expect(Array.from(w.posted[0].message.challenge as Uint8Array)).toEqual([1, 2, 3]);
    expect(JSON.stringify(w.posted[0].message)).not.toMatch(/private|private_key|user_handle/i);

    w.deliver(resposta());
    await expect(w.promessa).resolves.toMatchObject({
      credentialIdB64: VALID_CREDENTIAL.credentialIdB64,
      clientDataJSON: VALID_CREDENTIAL.clientDataJSON,
    });
    const valor = (await w.promessa) as { attestationObject: unknown };
    expect(valor.attestationObject).toBeInstanceOf(Uint8Array);
    expect(Array.from(valor.attestationObject as Uint8Array)).toEqual(VALID_CREDENTIAL.attestationObject);
    expect(w.listeners.size).toBe(0);
  });

  it('ignora eco, outra janela, outro canal/direction/action/requestId: só a resposta correlata resolve', async () => {
    const w = await iniciar();
    w.deliver({ ...w.posted[0].message });
    w.deliver(resposta(), {});
    w.deliver(resposta({ channel: '__outro__' }));
    w.deliver(resposta({ direction: 'request' }));
    w.deliver(resposta({ action: 'get' }));
    w.deliver(resposta({ requestId: 'outro' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado().feito).toBe(false);
    w.deliver(resposta({ extra: 'campo ignorado' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado().feito).toBe(true);
  });

  it('resposta refused, result desconhecido ou campos públicos inválidos resolve null sem lançar', async () => {
    const casos: Array<[string, Record<string, unknown>]> = [
      ['refused', resposta({ result: 'refused', ...{ credentialIdB64: undefined, clientDataJSON: undefined, attestationObject: undefined } })],
      ['result outro', resposta({ result: 'timeout' })],
      ['credentialId inválido', resposta({ credentialIdB64: '!!!' })],
      ['clientDataJSON número', resposta({ clientDataJSON: 1 })],
      ['attestationObject string', resposta({ attestationObject: 'AQID' })],
      ['attestationObject acima do teto', resposta({ attestationObject: new Array(MAX_ATTESTATION_BYTES + 1).fill(0) })],
    ];
    const errados: string[] = [];
    for (const [nome, msg] of casos) {
      const w = await iniciar();
      w.deliver(msg);
      await vi.advanceTimersByTimeAsync(0);
      if (!w.estado().feito || w.estado().valor !== null) errados.push(`${nome}: ${JSON.stringify(w.estado())}`);
      if (w.listeners.size !== 0) errados.push(`${nome}: listener ficou`);
    }
    expect(errados).toEqual([]);
  });

  it('sem resposta: o prazo resolve null, remove o listener e resposta atrasada não muda nada', async () => {
    const w = await iniciar(1234);
    await vi.advanceTimersByTimeAsync(1233);
    expect(w.estado().feito).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.estado().feito).toBe(true);
    expect(w.estado().valor).toBeNull();
    expect(w.listeners.size).toBe(0);
    expect(CREATE_CONFIRMATION_TIMEOUT_MS).toBe(5000);
  });

  it('postMessage que lança (ex.: origem opaca "null"): resolve null e limpa o listener', async () => {
    const w = fakeWindow();
    w.win.postMessage = () => {
      throw new SyntaxError('target origin null');
    };
    const promessa = requestCreatePasskey(w.win, PARAMS, {
      requestId: 'r1',
      targetOrigin: 'https://bank.com',
      timeoutMs: TIMEOUT,
    });
    await expect(promessa).resolves.toBeNull();
    expect(w.listeners.size).toBe(0);
  });

  it('param rpId/userName ausentes são enviados como undefined e não quebram o pedido', async () => {
    const w = await iniciar(TIMEOUT, { rpId: undefined, userName: undefined, challenge: new Uint8Array([4]) });
    expect(Object.keys(w.posted[0].message).sort()).toEqual(
      ['action', 'channel', 'challenge', 'direction', 'requestId', 'rpId', 'userName'],
    );
    expect(w.posted[0].message.rpId).toBeUndefined();
    expect(w.posted[0].message.userName).toBeUndefined();
    w.deliver(resposta());
    await vi.advanceTimersByTimeAsync(0);
    expect(w.estado().feito).toBe(true);
    expect(w.estado().valor).not.toBeNull();
  });
});

describe('relayCreateRequest (bridge -> background -> MAIN, P132)', () => {
  function bufete(data: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      channel: WEBAUTHN_CHANNEL,
      direction: 'request',
      action: 'create',
      requestId: 'r1',
      rpId: 'bank.com',
      userName: 'ana',
      challenge: Uint8Array.from([1, 2, 3]),
      ...data,
    };
  }

  function deps(send: (message: Record<string, unknown>) => Promise<unknown>) {
    return { send: vi.fn(send), post: vi.fn() };
  }

  function refused(): Record<string, unknown> {
    return {
      channel: WEBAUTHN_CHANNEL,
      direction: 'response',
      action: 'create',
      requestId: 'r1',
      result: 'refused',
    };
  }

  it('repete ao background só type/rpId/userName/challenge, com challenge em number[], e volta só os campos públicos', async () => {
    const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL, privateKeyHex: 'SEGREDO', userHandleB64: 'user-handle' }));
    const pedido = bufete();
    await relayCreateRequest(pedido, d);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send.mock.calls[0][0]).toStrictEqual({
      type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
      rpId: 'bank.com',
      userName: 'ana',
      challenge: [1, 2, 3],
    });
    expect(Array.isArray(d.send.mock.calls[0][0].challenge)).toBe(true);
    expect(d.post).toHaveBeenCalledTimes(1);
    expect(d.post.mock.calls[0][0]).toStrictEqual({
      channel: WEBAUTHN_CHANNEL,
      direction: 'response',
      action: 'create',
      requestId: 'r1',
      result: 'created',
      ...VALID_CREDENTIAL,
    });
    expect(Object.keys(d.post.mock.calls[0][0]).sort()).toEqual(
      ['action', 'attestationObject', 'channel', 'clientDataJSON', 'credentialIdB64', 'direction', 'requestId', 'result'],
    );
    expect(JSON.stringify(d.post.mock.calls[0][0])).not.toMatch(/SEGREDO|private|user-handle|userHandle/);
  });

  it('rpId/userName ausentes: o background recebe mensagem sem essas chaves', async () => {
    const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
    const sem = bufete({ rpId: undefined, userName: undefined });
    await relayCreateRequest(sem, d);
    expect(d.send.mock.calls[0][0]).toStrictEqual({
      type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
      challenge: [1, 2, 3],
    });
  });

  it('qualquer resposta do background que não seja { ok: true } com campos válidos vira refused', async () => {
    const respostas: Array<[string, unknown]> = [
      ['undefined', undefined],
      ['false', { ok: false }],
      ['sem ok', VALID_CREDENTIAL],
      ['ok não booleano', { ok: 'true', ...VALID_CREDENTIAL }],
      ['sem credential', { ok: true, clientDataJSON: VALID_CREDENTIAL.clientDataJSON, attestationObject: [1] }],
      ['credential inválido', { ok: true, ...VALID_CREDENTIAL, credentialIdB64: '!!!' }],
      ['clientDataJSON número', { ok: true, ...VALID_CREDENTIAL, clientDataJSON: 1 }],
      ['attestation não array', { ok: true, ...VALID_CREDENTIAL, attestationObject: new Uint8Array([1]) }],
    ];
    const errados: string[] = [];
    for (const [nome, resposta] of respostas) {
      const d = deps(async () => resposta);
      await relayCreateRequest(bufete(), d);
      if (JSON.stringify(d.post.mock.calls[0]?.[0]) !== JSON.stringify(refused())) errados.push(nome);
    }
    expect(errados).toEqual([]);
  });

  it('send rejeitando ou lançando síncrono: responde refused sem propagar', async () => {
    const rejeita = deps(async () => {
      throw new Error('Extension context invalidated');
    });
    await relayCreateRequest(bufete(), rejeita);
    expect(rejeita.post.mock.calls[0]?.[0]).toStrictEqual(refused());

    const lanca = {
      send: vi.fn((): Promise<unknown> => {
        throw new Error('Extension context invalidated');
      }),
      post: vi.fn(),
    };
    await relayCreateRequest(bufete(), lanca);
    expect(lanca.post.mock.calls[0]?.[0]).toStrictEqual(refused());
  });

  it('post que lança é engolido', async () => {
    const d = deps(async () => ({ ok: false }));
    d.post.mockImplementation(() => {
      throw new Error('janela sumiu');
    });
    await expect(relayCreateRequest(bufete(), d)).resolves.toBeUndefined();
  });

  it('dado que não é pedido create de requestId válido: não chama send nem post', async () => {
    const casos: Array<[string, unknown]> = [
      ['null', null],
      ['string', 'x'],
      ['undefined', undefined],
      ['direção response', bufete({ direction: 'response' })],
      ['ação ausente', bufete({ action: undefined })],
      ['ação get', bufete({ action: 'get' })],
      ['outro canal', bufete({ channel: '__truthid_vault_edit__' })],
      ['sem requestId', bufete({ requestId: undefined })],
      ['requestId vazio', bufete({ requestId: '' })],
      ['requestId número', bufete({ requestId: 1 })],
      ['requestId acima do teto', bufete({ requestId: 'a'.repeat(MAX_REQUEST_ID_LENGTH + 1) })],
    ];
    const errados: string[] = [];
    for (const [nome, data] of casos) {
      const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
      await relayCreateRequest(data, d);
      if (d.send.mock.calls.length !== 0 || d.post.mock.calls.length !== 0) errados.push(nome);
    }
    expect(errados).toEqual([]);
  });

  it('rpId/userName/challenge inválidos: responde refused sem enviar ao background', async () => {
    const casos: Array<[string, Record<string, unknown>]> = [
      ['rpId número', bufete({ rpId: 1 })],
      ['rpId vazio', bufete({ rpId: '' })],
      ['rpId acima do teto', bufete({ rpId: 'a'.repeat(MAX_RP_ID_LENGTH + 1) })],
      ['userName número', bufete({ userName: 1 })],
      ['userName nulo', bufete({ userName: null })],
      ['userName surrogate isolado', bufete({ userName: 'a\ud800b' })],
      ['challenge ausente', bufete({ challenge: undefined })],
      ['challenge esparso', bufete({ challenge: [1, , 3] })],
      ['challenge byte 256', bufete({ challenge: [256] })],
      ['challenge acima do teto', bufete({ challenge: new Array(MAX_CHALLENGE_BYTES + 1).fill(0) })],
      ['challenge tipo errado', bufete({ challenge: new Uint16Array([1]) })],
    ];
    const errados: string[] = [];
    for (const [nome, data] of casos) {
      const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
      await relayCreateRequest(data, d);
      if (d.send.mock.calls.length !== 0) errados.push(`${nome}: send`);
      if (JSON.stringify(d.post.mock.calls[0]?.[0]) !== JSON.stringify(refused())) errados.push(`${nome}: post`);
    }
    expect(errados).toEqual([]);
  });
});
