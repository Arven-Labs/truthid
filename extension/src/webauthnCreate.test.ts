import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import {
  CREATE_CONFIRMATION_TIMEOUT_MS,
  requestCreatePasskey,
  type CreateRequestParams,
  type MessageEventLike,
  type WindowLike,
} from './webauthnCreate';
import { relayCreateRequest } from './webauthnBridgeRelay';
import {
  MAX_ATTESTATION_BYTES,
  MAX_CHALLENGE_BYTES,
  MAX_CLIENT_DATA_JSON_CHARS,
  MAX_CREDENTIAL_ID_B64_CHARS,
  MAX_REQUEST_ID_LENGTH,
  MAX_RP_ID_LENGTH,
  MAX_USERNAME_CHARS,
  WEBAUTHN_CHANNEL,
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
  const abs = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
  const resolver = (baseAbs: string, spec: string): string | null => {
    const base = resolve(dirname(baseAbs), spec);
    const candidatos = [base, `${base}.ts`, `${base}/index.ts`];
    if (base.endsWith('.js')) candidatos.push(base.replace(/\.js$/, '.ts'));
    for (const cand of candidatos) {
      if (existsSync(cand)) return cand;
    }
    return null;
  };
  interface Fecho {
    files: Set<string>;
    externals: string[];
    naoResolvidos: string[];
  }
  // Segue imports relativos recursivamente (from '...', import '...' e import('...')).
  // Specifier relativo que não resolve NÃO é descartado: vai para `naoResolvidos` (falha fechada).
  function fecho(entryAbs: string): Fecho {
    const pendentes = [entryAbs];
    const files = new Set<string>();
    const externals: string[] = [];
    const naoResolvidos: string[] = [];
    while (pendentes.length > 0) {
      const atual = pendentes.pop()!;
      if (files.has(atual)) continue;
      files.add(atual);
      const texto = readFileSync(atual, 'utf8');
      for (const m of texto.matchAll(/(?:from\s*|import\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
        const spec = m[1];
        if (spec.startsWith('.')) {
          const alvo = resolver(atual, spec);
          if (alvo !== null) pendentes.push(alvo);
          else naoResolvidos.push(`${atual} -> ${spec}`);
        } else {
          externals.push(spec);
        }
      }
    }
    return { files, externals, naoResolvidos };
  }
  function proibidos(f: Fecho): string[] {
    const porArquivo = [...f.files].filter((p) => /(?:^|\/)(?:webauthn|passkeyCreate|pendingEdits)\.ts$/.test(p));
    const porExterno = f.externals.filter((s) => s.startsWith('@noble/'));
    return [...porArquivo, ...porExterno];
  }
  // Heurística de linha (não é parser de JS): tira comentários de linha inteira; bloco
  // fechado com código na mesma linha ou comentário inline ficam como limite conhecido.
  const semComentario = (texto: string) =>
    texto
      .split('\n')
      .filter((linha) => !/^\s*(\/\/|\/\*|\*)/.test(linha))
      .join('\n');

  it('o fecho transitivo de MAIN e bridge não alcança webauthn.ts/passkeyCreate.ts/pendingEdits.ts/@noble', () => {
    const main = fecho(abs('../entrypoints/webauthn.content.ts'));
    const bridge = fecho(abs('../entrypoints/webauthn-bridge.content.ts'));
    expect(main.naoResolvidos).toEqual([]);
    expect(bridge.naoResolvidos).toEqual([]);
    expect(proibidos(main)).toEqual([]);
    expect(proibidos(bridge)).toEqual([]);
    // Nenhum dos dois carrega pacote externo (alias ~/@ apareceria aqui como externo).
    expect(main.externals).toEqual([]);
    expect(bridge.externals).toEqual([]);
    // O relay e o cliente MAIN ficaram de lados opostos do grafo.
    expect([...main.files].some((p) => p.endsWith('webauthnBridgeRelay.ts'))).toBe(false);
    expect([...bridge.files].some((p) => p.endsWith('webauthnBridgeRelay.ts'))).toBe(true);
    expect([...bridge.files].some((p) => p.endsWith('webauthnCreate.ts'))).toBe(false);
  });

  it('o fecho do MAIN não usa `chrome.` (realm sem API de extensão); bridge usa como controle', () => {
    const main = fecho(abs('../entrypoints/webauthn.content.ts'));
    const usamChrome = [...main.files].filter((p) => /\bchrome\b/.test(semComentario(readFileSync(p, 'utf8'))));
    expect(usamChrome).toEqual([]);
    const bridgeCodigo = semComentario(readFileSync(abs('../entrypoints/webauthn-bridge.content.ts'), 'utf8'));
    expect(/\bchrome\b/.test(bridgeCodigo)).toBe(true);
  });

  it('controles positivos: o walker acha dependências relativas e acusa quem importa o gerador', () => {
    const main = fecho(abs('../entrypoints/webauthn.content.ts'));
    expect([...main.files].some((p) => p.endsWith('webauthnCreateProtocol.ts'))).toBe(true);
    const req = fecho(abs('./webauthnRequest.ts'));
    expect(proibidos(req).some((p) => p.endsWith('webauthn.ts'))).toBe(true);
    expect(proibidos(req).some((p) => p.startsWith('@noble/'))).toBe(true);
    expect(proibidos(fecho(abs('./webauthn.ts'))).some((p) => p.startsWith('@noble/'))).toBe(true);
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
      // MAIN -> bridge isolated: o typed array clonado pode não ser `instanceof Uint8Array` do realm.
      ['Uint8Array de outro realm', runInNewContext('new Uint8Array([4, 5])'), [4, 5]],
    ];
    const errados = casos
      .filter(([, value, esperado]) => {
        const got = parseCreateChallenge(value);
        return got === null || !isDeepStrictEqual(got, esperado);
      })
      .map(([nome, , esperado]) => `${nome} (esperado ${esperado.length} bytes)`);
    expect(errados).toEqual([]);
  });

  it('recusa acima do teto, esparso, não-inteiro, fora de 0..255 e tipos não aceitos', () => {
    const esparso = new Array(3);
    esparso[0] = 1;
    esparso[2] = 3;
    const u16Forjado = new Uint16Array([1, 2]);
    Object.defineProperty(u16Forjado, Symbol.toStringTag, { value: 'Uint8Array' });
    const dvForjado = new DataView(new ArrayBuffer(2));
    Object.defineProperty(dvForjado, Symbol.toStringTag, { value: 'Uint8Array' });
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
      ['objeto no array', [{}]],
      ['string no lugar de array', 'ABC'],
      ['objeto solto', {}],
      ['null', null],
      ['undefined', undefined],
      ['ArrayBuffer', new ArrayBuffer(3)],
      ['Uint16Array', new Uint16Array([1])],
      ['Uint16Array de outro realm', runInNewContext('new Uint16Array([1, 2])')],
      ['Uint16Array com tag forjada', u16Forjado],
      ['DataView com tag forjada', dvForjado],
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
    expect(
      publicCredentialFields({
        ...VALID_CREDENTIAL,
        credentialIdB64: 'a'.repeat(MAX_CREDENTIAL_ID_B64_CHARS),
        clientDataJSON: 'a'.repeat(MAX_CLIENT_DATA_JSON_CHARS),
      }),
    ).not.toBeNull();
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
      ['credentialIdB64 comprimento inválido (513)', { ...VALID_CREDENTIAL, credentialIdB64: 'a'.repeat(MAX_CREDENTIAL_ID_B64_CHARS + 1) }],
      // 516 é múltiplo de 4 (decodifica no atob): só o teto pode recusar.
      ['credentialIdB64 acima do teto (decodificável)', { ...VALID_CREDENTIAL, credentialIdB64: 'a'.repeat(MAX_CREDENTIAL_ID_B64_CHARS + 4) }],
      ['clientDataJSON número', { ...VALID_CREDENTIAL, clientDataJSON: 1 }],
      ['clientDataJSON surrogate isolado', { ...VALID_CREDENTIAL, clientDataJSON: 'a\ud800b' }],
      ['clientDataJSON acima do teto', { ...VALID_CREDENTIAL, clientDataJSON: 'a'.repeat(MAX_CLIENT_DATA_JSON_CHARS + 1) }],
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
    expect(w.posted[0].message).toMatchObject({
      channel: WEBAUTHN_CHANNEL,
      direction: 'request',
      action: 'create',
      requestId: 'r1',
    });
    expect(w.posted[0].message.rpId).toBeUndefined();
    expect(w.posted[0].message.userName).toBeUndefined();
    expect(w.posted[0].message.challenge).toBeInstanceOf(Uint8Array);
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

  it('rpId/userName ausentes ou null (como o ?? antigo): o background recebe mensagem sem essas chaves', async () => {
    const casos: Array<Record<string, unknown>> = [
      { rpId: undefined, userName: undefined },
      { rpId: null, userName: null },
    ];
    for (const over of casos) {
      const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
      await relayCreateRequest(bufete(over), d);
      expect(d.send.mock.calls[0][0]).toStrictEqual({
        type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
        challenge: [1, 2, 3],
      });
    }
  });

  it('userName no teto exato é aceito e chega ao background (o limite é >, não >=)', async () => {
    const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
    await relayCreateRequest(bufete({ userName: 'a'.repeat(MAX_USERNAME_CHARS) }), d);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect((d.send.mock.calls[0][0] as { userName?: string }).userName).toHaveLength(MAX_USERNAME_CHARS);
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
    const esperado = refused();
    for (const [nome, resposta] of respostas) {
      const d = deps(async () => resposta);
      await relayCreateRequest(bufete(), d);
      if (!isDeepStrictEqual(d.post.mock.calls[0]?.[0], esperado)) errados.push(nome);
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
      ['userName surrogate isolado', bufete({ userName: 'a\ud800b' })],
      ['userName acima do teto', bufete({ userName: 'a'.repeat(MAX_USERNAME_CHARS + 1) })],
      ['challenge ausente', bufete({ challenge: undefined })],
      ['challenge esparso', bufete({ challenge: [1, , 3] })],
      ['challenge byte 256', bufete({ challenge: [256] })],
      ['challenge acima do teto', bufete({ challenge: new Array(MAX_CHALLENGE_BYTES + 1).fill(0) })],
      ['challenge tipo errado', bufete({ challenge: new Uint16Array([1]) })],
    ];
    const errados: string[] = [];
    const esperado = refused();
    for (const [nome, data] of casos) {
      const d = deps(async () => ({ ok: true, ...VALID_CREDENTIAL }));
      await relayCreateRequest(data, d);
      if (d.send.mock.calls.length !== 0) errados.push(`${nome}: send`);
      if (!isDeepStrictEqual(d.post.mock.calls[0]?.[0], esperado)) errados.push(`${nome}: post`);
    }
    expect(errados).toEqual([]);
  });
});
