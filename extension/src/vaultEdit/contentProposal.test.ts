import { describe, expect, it, vi } from 'vitest';
import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import { CREATE_CONFIRMATION_TIMEOUT_MS } from '../webauthnCreate';
import {
  ENQUEUE_DEADLINE_MS,
  acceptContentProposal,
  handleEnqueueMessage,
  onEnqueueMessage,
  type ContentProposal,
} from './contentProposal';
import {
  DEFAULT_QUEUE_LIMITS,
  MAX_IN_FLIGHT,
  MAX_IN_FLIGHT_PER_TAB,
  MAX_PROPOSAL_BYTES,
  QueueFullError,
  createInFlightGate,
  utf8Size,
  type InFlightGate,
} from './queueLimits';

// P121 (Sessão 294): o corpo vem da página; origem e forma são conferidas no
// background com o `sender.url` do navegador. Valores de `Passkey` conforme
// `src/session/sessionState.ts:21-28`; as regras de `sign_count` (u32) e
// `created_at` (u64) espelham `desktop/src-tauri/src/vault_edit.rs:30-31`.

const TAB = 'https://example.com/login';

// Corpo que um produtor legítimo manda, mas com site/url MENTIDOS de propósito,
// para o teste distinguir "devolveu o corpo" de "fixou pela aba".
function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    site: 'mentira.com',
    url: 'https://mentira.com',
    username: 'u',
    password: 'p',
    notes: 'n',
    ...over,
  };
}

function passkey(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rp_id: 'example.com',
    credential_id_b64: 'Y3JlZA',
    user_handle_b64: 'dXNlcg',
    private_key_hex: 'ab'.repeat(32),
    sign_count: 0,
    created_at: 1700000000000,
    ...over,
  };
}

describe('acceptContentProposal: origem fixada pela aba', () => {
  it('site e url vêm da aba, não do corpo; o resto fica', () => {
    expect(acceptContentProposal(body(), TAB)).toStrictEqual({
      site: 'example.com',
      url: 'https://example.com',
      username: 'u',
      password: 'p',
      notes: 'n',
    });
  });

  it('porta e esquema ficam na url, a porta sai do site', () => {
    expect(acceptContentProposal(body(), 'https://example.com:8443/a')).toMatchObject({
      site: 'example.com',
      url: 'https://example.com:8443',
    });
    expect(acceptContentProposal(body(), 'http://example.com/a')).toMatchObject({
      site: 'example.com',
      url: 'http://example.com',
    });
  });

  it('formulário de cadastro real (newCredentialCapture) numa aba com porta', () => {
    const real = { site: 'example.com', url: 'https://example.com:8443', username: 'user', password: 'hunter2', notes: '' };
    expect(acceptContentProposal(real, 'https://example.com:8443/signup')).toStrictEqual({
      site: 'example.com',
      url: 'https://example.com:8443',
      username: 'user',
      password: 'hunter2',
      notes: '',
    });
  });

  it('o canal é só de criação: targetEntryId nunca sai', () => {
    const out = acceptContentProposal(body({ targetEntryId: 'e1' }), TAB);
    expect(out).toStrictEqual({
      site: 'example.com',
      url: 'https://example.com',
      username: 'u',
      password: 'p',
      notes: 'n',
    });
  });

  it('campos extras do corpo não saem (pubKey, id, createdAtMs, foo)', () => {
    const out = acceptContentProposal(
      body({ pubKey: 'abc', id: 'x', createdAtMs: 1, foo: 'bar' }),
      TAB,
    );
    expect(Object.keys(out ?? {}).sort()).toEqual(['notes', 'password', 'site', 'url', 'username']);
  });
});

describe('acceptContentProposal: sender inválido', () => {
  it('só http e https com host passam', () => {
    const errados = [
      undefined,
      '',
      'nao e url',
      'chrome-extension://abcdef/popup.html',
      'file:///etc/passwd',
      'about:blank',
      'data:text/html,x',
      'javascript:alert(1)',
      'ftp://example.com/',
    ].filter((u) => acceptContentProposal(body(), u) !== null);
    expect(errados).toEqual([]);
  });
});

describe('acceptContentProposal: forma do corpo', () => {
  it('corpo que não é objeto ou com campo de tipo errado ou faltando é recusado', () => {
    const { username: _u, ...semUsername } = body();
    const casos: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['array', []],
      ['string', 'x'],
      ['número', 42],
      ['password número', body({ password: 1 })],
      ['site objeto', body({ site: {} })],
      ['url null', body({ url: null })],
      ['notes número', body({ notes: 0 })],
      ['username faltando', semUsername],
    ];
    const aceitos = casos.filter(([, c]) => acceptContentProposal(c, TAB) !== null).map(([n]) => n);
    expect(aceitos).toEqual([]);
  });

  it('senha vazia ou só de espaços sem passkey é recusada (o Desktop recusaria o lote inteiro)', () => {
    // U+0085 (NEL): o `trim()` do JS não o remove, o `str::trim` do Rust (Desktop) sim.
    const aceitos = ['', ' ', '   ', '\t\n', '\u0085', ' \u0085 ']
      .filter((password) => acceptContentProposal(body({ password }), TAB) !== null)
      .map((p) => JSON.stringify(p));
    expect(aceitos).toEqual([]);
  });

  it('senha com conteúdo, mesmo cercada de espaços, é aceita e sai como veio', () => {
    expect(acceptContentProposal(body({ password: ' p ' }), TAB)).toMatchObject({ password: ' p ' });
  });

  it('senha vazia COM passkey é aceita', () => {
    expect(acceptContentProposal(body({ password: '', passkey: passkey() }), TAB)).not.toBeNull();
  });

  it('string com surrogate isolado em qualquer campo é recusada (o serde do Desktop recusaria o corpo todo)', () => {
    const loneHigh = 'a\ud800b';
    const loneLow = 'a\udc00b';
    const casos: Array<[string, unknown]> = [
      ['site', body({ site: loneHigh })],
      ['url', body({ url: loneLow })],
      ['username', body({ username: loneHigh })],
      ['password', body({ password: loneLow })],
      ['notes', body({ notes: loneHigh })],
      ['rp_id', body({ password: '', passkey: passkey({ rp_id: loneHigh }) })],
      ['credential_id_b64', body({ password: '', passkey: passkey({ credential_id_b64: loneLow }) })],
      ['user_handle_b64', body({ password: '', passkey: passkey({ user_handle_b64: loneHigh }) })],
      ['private_key_hex', body({ password: '', passkey: passkey({ private_key_hex: loneLow }) })],
    ];
    const aceitos = casos.filter(([, c]) => acceptContentProposal(c, TAB) !== null).map(([n]) => n);
    expect(aceitos).toEqual([]);
  });

  it('par de surrogates válido (emoji) é aceito', () => {
    expect(acceptContentProposal(body({ notes: 'ok 😀' }), TAB)).toMatchObject({ notes: 'ok 😀' });
  });
});

describe('acceptContentProposal: passkey e rp_id', () => {
  it('rp_id igual ao host da aba: aceita, site vira o rp_id, passkey sai só com os 6 campos', () => {
    const pk = passkey();
    const out = acceptContentProposal(body({ password: '', passkey: { ...pk, extra: 'x' } }), TAB);
    expect(out).toStrictEqual({
      site: 'example.com',
      url: 'https://example.com',
      username: 'u',
      password: '',
      notes: 'n',
      passkey: pk,
    });
  });

  it('rp_id é domínio pai do host: aceita, site vira o rp_id', () => {
    const out = acceptContentProposal(
      body({ password: '', passkey: passkey() }),
      'https://login.example.com/x',
    );
    expect(out).toMatchObject({ site: 'example.com', url: 'https://login.example.com' });
  });

  it('rp_id que não é o host nem um domínio pai dele é recusado', () => {
    const casos: Array<[string, string]> = [
      ['https://example.com/', 'bank.com'],
      ['https://example.com/', 'ample.com'],
      ['https://example.com/', 'com'],
      ['https://example.com/', 'evilexample.com'],
      ['https://example.com/', 'example.com.evil.com'],
      ['https://example.com/', ''],
      ['https://example.com/', ' example.com'],
      ['https://example.com/', 'example.com/x'],
      ['https://example.com/', 'user@example.com'],
      ['https://example.com/', 'example.com:443'],
      ['https://example.com./', 'com.'],
      // Formas que só PARECEM o host: o texto cru tem de já ser canônico.
      ['https://example.com/', 'EXAMPLE.com'],
      ['https://example.com/', 'ex%61mple.com'],
      ['https://example.com/', 'ｅｘａｍｐｌｅ.com'],
      ['https://example.com/', 'example。com'],
      ['https://example.com/', 'exa\u00admple.com'],
      ['https://example.com/', 'ex\u200bample.com'],
      ['https://xn--bnk-6cd.com/', 'bаnk.com'],
      ['https://bank.com.evil.com/', 'bank.com%2eevil.com'],
      ['https://[::1]/', '[::1]:443'],
      ['https://127.0.0.1/', '0x7f.1'],
      ['https://127.0.0.1/', '2130706433'],
      ['https://127.0.0.1/', '127.1'],
      ['https://example.com/', '.example.com'],
      ['https://a.b.example.com/', '..example.com'],
    ];
    const aceitos = casos
      .filter(([tab, rp]) => acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null)
      .map(([tab, rp]) => `${tab} rp=${JSON.stringify(rp)}`);
    expect(aceitos).toEqual([]);
  });

  it('IP e localhost só casam por igualdade', () => {
    const ok = (tab: string, rp: string) =>
      acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null;
    expect(ok('https://192.168.0.10/', '192.168.0.10')).toBe(true);
    expect(ok('http://localhost:3000/', 'localhost')).toBe(true);
    const recusados: Array<[string, string]> = [
      ['https://192.168.0.10/', '0.10'],
      ['https://192.168.0.10/', '168.0.10'],
      ['https://[::1]/', '1]'],
    ];
    const aceitos = recusados.filter(([tab, rp]) => ok(tab, rp));
    expect(aceitos).toEqual([]);
  });

  it('caixa e IDN: o host da aba vem canônico; o rp_id cru tem de ser a forma canônica', () => {
    const ok = (tab: string, rp: string) =>
      acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null;
    expect(ok('https://Example.COM/', 'example.com')).toBe(true);
    expect(ok('https://bücher.example/', 'xn--bcher-kva.example')).toBe(true);
    expect(ok('https://bücher.example/', 'bücher.example')).toBe(false);
    expect(ok('https://bücher.example/', 'bucher.example')).toBe(false);
  });

  it('aba com ponto final (FQDN): o rp padrão (location.hostname) é aceito', () => {
    const ok = (tab: string, rp: string) =>
      acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null;
    expect(ok('https://example.com./', 'example.com.')).toBe(true);
    expect(ok('https://example.com./', 'example.com')).toBe(true);
    expect(ok('https://login.example.com./', 'example.com.')).toBe(true);
    // rp com ponto final só vale em aba com ponto final (o valor gravado é o cru).
    expect(ok('https://example.com/', 'example.com.')).toBe(false);
    expect(
      acceptContentProposal(
        body({ password: '', passkey: passkey({ rp_id: 'example.com.' }) }),
        'https://example.com./',
      ),
    ).toMatchObject({ site: 'example.com.', passkey: { rp_id: 'example.com.' } });
    expect(ok('https://example.com./', 'other.com.')).toBe(false);
    expect(ok('https://example.com./', 'example.com..')).toBe(false);
  });

  it('com passkey a senha tem de ser vazia (senha junto herdaria o site de um domínio pai)', () => {
    expect(acceptContentProposal(body({ password: 'x', passkey: passkey() }), TAB)).toBeNull();
    expect(acceptContentProposal(body({ password: ' ', passkey: passkey() }), TAB)).toBeNull();
  });

  it('passkey só em contexto seguro: https, ou localhost; senha sem passkey vale em http', () => {
    const comPasskey = (tab: string, rp: string) =>
      acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null;
    expect(comPasskey('http://example.com/', 'example.com')).toBe(false);
    expect(comPasskey('http://login.example.com/', 'example.com')).toBe(false);
    expect(comPasskey('https://example.com/', 'example.com')).toBe(true);
    expect(comPasskey('http://localhost:3000/', 'localhost')).toBe(true);
    expect(comPasskey('http://localhost./', 'localhost.')).toBe(true);
    // `foo.localhost` ainda é recusado só pela regra de contexto (o rp casa por sufixo).
    expect(comPasskey('http://foo.localhost/', 'foo.localhost')).toBe(false);
    expect(comPasskey('http://foo.localhost/', 'localhost')).toBe(false);
    expect(comPasskey('http://localhost.evil.com/', 'localhost.evil.com')).toBe(false);
    expect(comPasskey('http://127.0.0.1/', '127.0.0.1')).toBe(false);
    expect(acceptContentProposal(body(), 'http://example.com/')).not.toBeNull();
  });

  it('passkey malformada é recusada', () => {
    const { credential_id_b64: _c, ...semCredencial } = passkey();
    const casos: Array<[string, unknown]> = [
      ['sem credential_id_b64', semCredencial],
      ['sign_count string', passkey({ sign_count: '1' })],
      ['sign_count 1.5', passkey({ sign_count: 1.5 })],
      ['sign_count -1', passkey({ sign_count: -1 })],
      ['sign_count 2^32', passkey({ sign_count: 2 ** 32 })],
      ['sign_count NaN', passkey({ sign_count: Number.NaN })],
      ['created_at -1', passkey({ created_at: -1 })],
      ['created_at 1.5', passkey({ created_at: 1.5 })],
      ['created_at acima do inteiro seguro', passkey({ created_at: Number.MAX_SAFE_INTEGER + 2 })],
      // Teto do celular (`DateTime.fromMillisecondsSinceEpoch(created_at * 1000)` lança acima).
      ['created_at 8640000000001', passkey({ created_at: 8_640_000_000_001 })],
      ['private_key_hex número', passkey({ private_key_hex: 1 })],
      ['rp_id número', passkey({ rp_id: 1 })],
      ['credential_id_b64 número', passkey({ credential_id_b64: 1 })],
      ['user_handle_b64 número', passkey({ user_handle_b64: 1 })],
      ['user_handle_b64 null', passkey({ user_handle_b64: null })],
      ['created_at string', passkey({ created_at: '1700000000000' })],
      ['credential_id_b64 não base64url', passkey({ credential_id_b64: '!!!' })],
      ['credential_id_b64 padding inválido', passkey({ credential_id_b64: 'AAAA==' })],
      ['credential_id_b64 + fora do alfabeto', passkey({ credential_id_b64: 'Y3Jl+A' })],
      ['credential_id_b64 vazio', passkey({ credential_id_b64: '' })],
      ['user_handle_b64 não base64url', passkey({ user_handle_b64: '!!!' })],
      ['user_handle_b64 padding inválido', passkey({ user_handle_b64: 'AAAA==' })],
      ['private_key_hex não hex', passkey({ private_key_hex: 'zz'.repeat(32) })],
      ['private_key_hex curto', passkey({ private_key_hex: 'ab'.repeat(31) })],
      ['private_key_hex longo', passkey({ private_key_hex: 'ab'.repeat(33) })],
      ['private_key_hex com 0x', passkey({ private_key_hex: `0x${'ab'.repeat(32)}` })],
      ['passkey string', 'x'],
      ['passkey array', []],
    ];
    const aceitos = casos
      .filter(([, pk]) => acceptContentProposal(body({ password: '', passkey: pk }), TAB) !== null)
      .map(([n]) => n);
    expect(aceitos).toEqual([]);
  });

  it('limites exatos de sign_count e created_at são aceitos', () => {
    const ok = (over: Record<string, unknown>) =>
      acceptContentProposal(body({ password: '', passkey: passkey(over) }), TAB) !== null;
    expect(ok({ sign_count: 0 })).toBe(true);
    expect(ok({ sign_count: 2 ** 32 - 1 })).toBe(true);
    expect(ok({ created_at: 0 })).toBe(true);
    expect(ok({ created_at: 8_640_000_000_000 })).toBe(true);
  });

  it('aceita base64url com -/_ , padding que decodifica e hex maiúsculo (P156)', () => {
    for (const ids of [
      { credential_id_b64: '-____________________w', user_handle_b64: '-____________________w' },
      { credential_id_b64: 'Y3JlZA==', user_handle_b64: 'Y3JlZA==' },
    ]) {
      const out = acceptContentProposal(
        body({
          password: '',
          passkey: passkey({ ...ids, private_key_hex: 'AB'.repeat(32) }),
        }),
        TAB,
      );
      expect(out?.passkey).toMatchObject({ ...ids, private_key_hex: 'AB'.repeat(32) });
    }
  });

  it('passkey null ou ausente vira "sem passkey" e o campo não sai', () => {
    for (const pk of [null, undefined]) {
      const out = acceptContentProposal(body({ passkey: pk }), TAB);
      expect(out).not.toBeNull();
      expect(Object.keys(out ?? {})).not.toContain('passkey');
    }
  });

  it('passkey do produtor real (webauthn.content) numa aba de subdomínio', () => {
    const real = {
      site: 'example.com',
      url: 'https://login.example.com',
      username: 'ana',
      password: '',
      notes: '',
      passkey: passkey(),
    };
    expect(acceptContentProposal(real, 'https://login.example.com/signup')).toStrictEqual({
      ...real,
      site: 'example.com',
    });
  });
});

describe('handleEnqueueMessage', () => {
  const valida = (): ContentProposal => body() as unknown as ContentProposal;

  it('mensagem de outro tipo ou sem proposta não chama add', () => {
    const add = vi.fn(async () => undefined);
    handleEnqueueMessage({ type: 'outro', proposal: valida() }, { url: TAB }, add);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE }, { url: TAB }, add);
    handleEnqueueMessage(undefined, { url: TAB }, add);
    expect(add).not.toHaveBeenCalled();
  });

  it('proposta válida: add recebe UMA vez a versão saneada, não o corpo', () => {
    const add = vi.fn(async () => undefined);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, { url: TAB }, add);
    expect(add).toHaveBeenCalledTimes(1);
    // Os tetos da fila seguem sempre ao `add` (senha também): P128 a.
    expect(add).toHaveBeenCalledWith(
      {
        site: 'example.com',
        url: 'https://example.com',
        username: 'u',
        password: 'p',
        notes: 'n',
      },
      { limits: DEFAULT_QUEUE_LIMITS },
    );
  });

  it('proposta recusada ou sender sem url: add não é chamado', () => {
    const add = vi.fn(async () => undefined);
    const vazia = body({ password: '' }) as unknown as ContentProposal;
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: vazia }, { url: TAB }, add);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, {}, add);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, undefined, add);
    expect(add).not.toHaveBeenCalled();
  });

  it('add que falha: devolve false sem lançar e avisa com texto fixo, sem a proposta', async () => {
    // P128 b: o handler agora devolve uma promise que NUNCA rejeita (a 1ª versão deste
    // teste, de antes do `stored`, usava um thenable só com `.catch`; foi reescrita).
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const add = vi.fn(async () => {
        throw new Error('quota SENT-erro');
      });
      // Proposta com passkey e valores-sentinela em todos os campos: qualquer um deles
      // (ou o erro) que chegasse ao log apareceria nos argumentos do `console.warn`.
      const comSegredos = body({
        username: 'SENT-user',
        password: '',
        notes: 'SENT-notes',
        passkey: passkey({ private_key_hex: '00ab'.repeat(16), credential_id_b64: 'U0VOVC1jcmVk' }),
      }) as unknown as ContentProposal;
      const stored = await handleEnqueueMessage(
        { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: comSegredos },
        { url: TAB },
        add,
      );
      expect(add).toHaveBeenCalledTimes(1);
      expect(stored).toBe(false);
      // Argumentos exatos: só o texto fixo, nenhum segundo argumento (nem o erro).
      expect(aviso.mock.calls).toEqual([
        ['TruthID: falha ao gravar uma proposta na fila (storage da sessão).'],
      ]);
    } finally {
      aviso.mockRestore();
    }
  });
});

// P128 b (Sessão 297): o background confirma ao bridge se a proposta ficou gravada,
// para o interceptor só entregar a passkey ao site nesse caso.
describe('handleEnqueueMessage: devolve se a proposta ficou gravada', () => {
  const valida = (): ContentProposal => body() as unknown as ContentProposal;

  it('proposta aceita e add resolve: true, depois de esperar o add', async () => {
    let gravou = false;
    const add = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      gravou = true;
    });
    const stored = await handleEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
      { url: TAB },
      add,
    );
    expect(stored).toBe(true);
    // `stored` só vale depois de a gravação terminar (não antes).
    expect(gravou).toBe(true);
  });

  it('proposta recusada pelo filtro: false e add não é chamado', async () => {
    const add = vi.fn(async () => undefined);
    const vazia = body({ password: '' }) as unknown as ContentProposal;
    expect(await handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: vazia }, { url: TAB }, add)).toBe(false);
    expect(await handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, {}, add)).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });

  it('mensagem de outro tipo ou sem proposta: false', async () => {
    const add = vi.fn(async () => undefined);
    expect(await handleEnqueueMessage({ type: 'outro', proposal: valida() }, { url: TAB }, add)).toBe(false);
    expect(await handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE }, { url: TAB }, add)).toBe(false);
    expect(await handleEnqueueMessage(undefined, { url: TAB }, add)).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });
});

// O listener do background só pode responder às mensagens DESTE tipo: os outros
// handlers (autofill, login por passkey) respondem de forma assíncrona e a primeira
// resposta ganha, então uma resposta a todo tipo os derrubaria.
describe('onEnqueueMessage: o listener do background', () => {
  const valida = (): ContentProposal => body() as unknown as ContentProposal;
  const livre = (): InFlightGate => createInFlightGate({ max: MAX_IN_FLIGHT, maxPerKey: MAX_IN_FLIGHT_PER_TAB });

  it('mensagem de outro tipo: devolve undefined e não responde nem chama add', async () => {
    const add = vi.fn(async () => undefined);
    const sendResponse = vi.fn();
    const retorno = onEnqueueMessage({ type: 'outro', proposal: valida() }, { url: TAB }, sendResponse, add, livre());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(retorno).toBeUndefined();
    expect(sendResponse).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('o próprio tipo: devolve true (canal aberto) e responde { stored: true } depois de gravar', async () => {
    const add = vi.fn(async () => undefined);
    const sendResponse = vi.fn();
    const retorno = onEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
      { url: TAB },
      sendResponse,
      add,
      livre(),
    );
    expect(retorno).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls[0]).toStrictEqual([{ stored: true }]);
  });

  // O prazo existe por causa da passkey órfã (o site já caiu no `create` nativo e a
  // proposta seria gravada tarde). Senha capturada (`newCredentialCapture.ts`, fire-and-
  // forget, ninguém espera) continua sendo gravada mesmo com a fila lenta, como antes.
  const comPasskey = (): ContentProposal =>
    body({ password: '', passkey: passkey() }) as unknown as ContentProposal;

  it('proposta de passkey: o add recebe o prazo agora + ENQUEUE_DEADLINE_MS, menor que o do MAIN world', async () => {
    const add = vi.fn(async (_proposal: unknown, _options?: unknown) => undefined);
    const sendResponse = vi.fn();
    onEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: comPasskey() },
      { url: TAB },
      sendResponse,
      add,
      livre(),
      () => 1_000_000,
    );
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][1]).toStrictEqual({
      notAfterMs: 1_000_000 + ENQUEUE_DEADLINE_MS,
      limits: DEFAULT_QUEUE_LIMITS,
    });
    // O background desiste antes de o MAIN world cair no `create` nativo (sem a folga
    // da ida e volta, que não está medida: ver o limite (3) do P128 no PENDING).
    expect(ENQUEUE_DEADLINE_MS).toBeGreaterThan(0);
    expect(ENQUEUE_DEADLINE_MS).toBeLessThan(CREATE_CONFIRMATION_TIMEOUT_MS);
  });

  it('proposta de senha (sem passkey): o add é chamado SEM prazo, mas COM os tetos da fila', async () => {
    const add = vi.fn(async (_proposal: unknown, _options?: unknown) => undefined);
    const sendResponse = vi.fn();
    onEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
      { url: TAB },
      sendResponse,
      add,
      livre(),
      () => 1_000_000,
    );
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(add).toHaveBeenCalledTimes(1);
    // Premissa: a proposta de senha chegou ao `add` e foi aceita.
    expect(sendResponse.mock.calls[0]).toStrictEqual([{ stored: true }]);
    // P128 a: senha postada pela página também é contada (era o vetor da inundação).
    expect(add.mock.calls[0][1]).toStrictEqual({ limits: DEFAULT_QUEUE_LIMITS });
  });

  it('add rejeita ou filtro recusa: responde { stored: false } uma vez', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const falha = vi.fn(async () => {
        throw new Error('quota');
      });
      const respostaA = vi.fn();
      expect(
        onEnqueueMessage(
          { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
          { url: TAB },
          respostaA,
          falha,
          livre(),
        ),
      ).toBe(true);
      await vi.waitFor(() => expect(respostaA).toHaveBeenCalledTimes(1));
      expect(respostaA.mock.calls[0]).toStrictEqual([{ stored: false }]);

      const respostaB = vi.fn();
      const add = vi.fn(async () => undefined);
      expect(
        onEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, {}, respostaB, add, livre()),
      ).toBe(true);
      await vi.waitFor(() => expect(respostaB).toHaveBeenCalledTimes(1));
      expect(respostaB.mock.calls[0]).toStrictEqual([{ stored: false }]);
      expect(add).not.toHaveBeenCalled();
    } finally {
      aviso.mockRestore();
    }
  });

  it('teto por aba: a 3ª do canal na mesma aba responde { stored: false } sem chamar o add; outra aba passa', async () => {
    const gate = livre();
    const pendentes: Array<() => void> = [];
    // `add` que só termina quando o teste manda: os pedidos ficam em voo.
    const add = vi.fn(
      (_proposal: unknown, _options?: unknown) => new Promise<void>((resolve) => pendentes.push(resolve)),
    );
    const respostas = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const enviar = (i: number, tabId: number) =>
      onEnqueueMessage(
        { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
        { url: TAB, tab: { id: tabId } },
        respostas[i],
        add,
        gate,
      );
    enviar(0, 7);
    enviar(1, 7);
    // Premissa: as duas primeiras da aba 7 chegaram ao `add`, e seguem em voo.
    expect(add).toHaveBeenCalledTimes(2);
    enviar(2, 7);
    // A recusa não chega ao `add` (sem I/O), e isso vale de forma síncrona.
    expect(add).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(respostas[2]).toHaveBeenCalledTimes(1));
    expect(respostas[2].mock.calls[0]).toStrictEqual([{ stored: false }]);
    enviar(3, 8);
    expect(add).toHaveBeenCalledTimes(3);
    pendentes.forEach((resolve) => resolve());
    await vi.waitFor(() => expect(respostas[3]).toHaveBeenCalledTimes(1));
  });

  it('handleEnqueueMessage rejeitando (gate.tryEnter lança): devolve true e responde { stored: false } uma vez', async () => {
    const gate = {
      tryEnter: () => {
        throw new Error('gate');
      },
    } as unknown as InFlightGate;
    const add = vi.fn(async () => undefined);
    const sendResponse = vi.fn();

    expect(
      onEnqueueMessage(
        { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
        { url: TAB },
        sendResponse,
        add,
        gate,
      ),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse.mock.calls).toStrictEqual([[{ stored: false }]]);
    expect(add).not.toHaveBeenCalled();
  });

  it('sendResponse lançando no sucesso: chamado uma vez só, sem propagar nem chamar de novo', async () => {
    const add = vi.fn(async () => undefined);
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(
      onEnqueueMessage(
        { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() },
        { url: TAB },
        sendResponse,
        add,
        livre(),
      ),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});

// P128 a (Sessão 298): `stored: false` sem I/O quando o gate recusa; vaga solta
// SEMPRE (sucesso, falha, filtro, tamanho), e a recusa por teto da fila é muda.
describe('handleEnqueueMessage: tetos da fila (P128 a)', () => {
  const valida = (): ContentProposal => body() as unknown as ContentProposal;
  const msg = (proposal: ContentProposal) => ({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal });

  function gateEspia(recusa = false) {
    const soltar = vi.fn();
    const tryEnter = vi.fn((_key: string) => (recusa ? null : soltar));
    return { gate: { tryEnter } as InFlightGate, soltar, tryEnter };
  }

  it('a chave do gate é a aba do sender; sem aba usa um balde próprio', async () => {
    const { gate, tryEnter } = gateEspia();
    const add = vi.fn(async () => undefined);
    await handleEnqueueMessage(msg(valida()), { url: TAB, tab: { id: 7 } }, add, undefined, gate);
    await handleEnqueueMessage(msg(valida()), { url: TAB }, add, undefined, gate);
    expect(tryEnter.mock.calls).toEqual([['tab:7'], ['sem-aba']]);
  });

  it('gate recusa: false, add não é chamado e nada é avisado', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { gate, soltar } = gateEspia(true);
      const add = vi.fn(async () => undefined);
      expect(await handleEnqueueMessage(msg(valida()), { url: TAB, tab: { id: 1 } }, add, undefined, gate)).toBe(false);
      expect(add).not.toHaveBeenCalled();
      expect(soltar).not.toHaveBeenCalled();
      expect(aviso).not.toHaveBeenCalled();
    } finally {
      aviso.mockRestore();
    }
  });

  it('a vaga é solta UMA vez em cada desfecho: sucesso, add que falha, filtro, tamanho', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const desfechos: Array<[string, ContentProposal, () => Promise<unknown>]> = [
        ['sucesso', valida(), async () => undefined],
        [
          'add falha',
          valida(),
          async () => {
            throw new Error('quota');
          },
        ],
        ['filtro recusa', body({ password: '' }) as unknown as ContentProposal, async () => undefined],
        // Pelo pré-teto do tamanho cru (soma de unidades > teto).
        ['grande demais (cru)', body({ password: 'x'.repeat(MAX_PROPOSAL_BYTES) }) as unknown as ContentProposal, async () => undefined],
        // Pelo teto de bytes do saneado: 12000 ideogramas passam no pré-teto (12000 unidades).
        ['grande demais (bytes)', body({ password: '一'.repeat(12_000) }) as unknown as ContentProposal, async () => undefined],
      ];
      const errados: string[] = [];
      for (const [nome, proposal, comportamento] of desfechos) {
        const { gate, soltar, tryEnter } = gateEspia();
        await handleEnqueueMessage(msg(proposal), { url: TAB, tab: { id: 1 } }, vi.fn(comportamento), undefined, gate);
        if (tryEnter.mock.calls.length !== 1 || soltar.mock.calls.length !== 1) {
          errados.push(`${nome}: entrou ${tryEnter.mock.calls.length}x, soltou ${soltar.mock.calls.length}x`);
        }
      }
      expect(errados).toEqual([]);
    } finally {
      aviso.mockRestore();
    }
  });

  it('a vaga só é solta DEPOIS de o add terminar (pedido em voo conta enquanto grava)', async () => {
    const { gate, soltar } = gateEspia();
    let terminar: () => void = () => undefined;
    const add = vi.fn(() => new Promise<void>((resolve) => (terminar = resolve)));
    const resultado = handleEnqueueMessage(msg(valida()), { url: TAB, tab: { id: 1 } }, add, undefined, gate);
    expect(add).toHaveBeenCalledTimes(1);
    expect(soltar).not.toHaveBeenCalled();
    terminar();
    expect(await resultado).toBe(true);
    expect(soltar).toHaveBeenCalledTimes(1);
  });

  it('add recusa por QueueFullError: false, sem console.warn e sem a proposta em log', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const add = vi.fn(async () => {
        throw new QueueFullError();
      });
      expect(await handleEnqueueMessage(msg(valida()), { url: TAB }, add)).toBe(false);
      expect(add).toHaveBeenCalledTimes(1);
      expect(aviso).not.toHaveBeenCalled();
    } finally {
      aviso.mockRestore();
    }
  });

  // O tamanho vale em BYTES UTF-8 do JSON da proposta SANEADA (a que vai para a fila).
  const tamanhoDa = (proposal: Record<string, unknown>): number =>
    utf8Size(JSON.stringify(acceptContentProposal(proposal, TAB)));
  const comSenha = (senha: string) => body({ password: senha });

  it('proposta de exatamente 32 KB: grava; 1 byte a mais: false sem chamar o add', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const base = tamanhoDa(comSenha('x'));
      const noLimite = 'x'.repeat(MAX_PROPOSAL_BYTES - base + 1);
      // Premissas: a conta fecha no byte, nos dois lados.
      expect(tamanhoDa(comSenha(noLimite))).toBe(MAX_PROPOSAL_BYTES);
      expect(tamanhoDa(comSenha(`${noLimite}x`))).toBe(MAX_PROPOSAL_BYTES + 1);

      const add = vi.fn(async () => undefined);
      expect(await handleEnqueueMessage(msg(comSenha(noLimite) as unknown as ContentProposal), { url: TAB }, add)).toBe(true);
      expect(add).toHaveBeenCalledTimes(1);
      expect(
        await handleEnqueueMessage(msg(comSenha(`${noLimite}x`) as unknown as ContentProposal), { url: TAB }, add),
      ).toBe(false);
      expect(add).toHaveBeenCalledTimes(1);
      expect(aviso).not.toHaveBeenCalled();
    } finally {
      aviso.mockRestore();
    }
  });

  it('o tamanho conta BYTES, não unidades UTF-16: 12000 ideogramas (36000 bytes) são recusados', async () => {
    const ideogramas = '一'.repeat(12_000);
    // Premissa: menos unidades que o teto, mais bytes que o teto.
    expect(ideogramas.length).toBeLessThan(MAX_PROPOSAL_BYTES);
    expect(tamanhoDa(comSenha(ideogramas))).toBeGreaterThan(MAX_PROPOSAL_BYTES);
    const add = vi.fn(async () => undefined);
    expect(await handleEnqueueMessage(msg(comSenha(ideogramas) as unknown as ContentProposal), { url: TAB }, add)).toBe(
      false,
    );
    expect(add).not.toHaveBeenCalled();
  });

  // O teto mede a proposta SANEADA (a que vai para a fila), não o corpo cru da página:
  // `site` e `url` do corpo são trocados pelos da aba, e campos extras são descartados.
  it('campo extra grande que o saneamento descarta: a proposta é gravada (o teto mede o saneado, não o cru)', async () => {
    const add = vi.fn(async () => undefined);
    const comExtra = body({ extra: 'z'.repeat(40_000) }) as unknown as ContentProposal;
    // Premissa: o corpo cru passa do teto, o saneado não.
    expect(utf8Size(JSON.stringify(comExtra))).toBeGreaterThan(MAX_PROPOSAL_BYTES);
    expect(tamanhoDa(comExtra as unknown as Record<string, unknown>)).toBeLessThan(MAX_PROPOSAL_BYTES);
    expect(await handleEnqueueMessage(msg(comExtra), { url: TAB }, add)).toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('o saneado passa do teto por causa do site/url da aba (mais longos que os do corpo): recusa, mesmo com o cru abaixo', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const curto = (senha: string) => body({ site: 'a', url: 'b', password: senha });
      const base = tamanhoDa(curto('x'));
      // Senha que deixa o saneado em MAX+1 bytes; o cru fica ~28 bytes menor.
      const senha = 'x'.repeat(MAX_PROPOSAL_BYTES - base + 2);
      expect(tamanhoDa(curto(senha))).toBe(MAX_PROPOSAL_BYTES + 1);
      expect(utf8Size(JSON.stringify(curto(senha)))).toBeLessThanOrEqual(MAX_PROPOSAL_BYTES);
      const add = vi.fn(async () => undefined);
      expect(await handleEnqueueMessage(msg(curto(senha) as unknown as ContentProposal), { url: TAB }, add)).toBe(false);
      expect(add).not.toHaveBeenCalled();
    } finally {
      aviso.mockRestore();
    }
  });

  // Pré-teto do `length` cru: recusa ANTES da regex de surrogate, do `JSON.stringify` e do
  // `TextEncoder`. O resultado (`false`) é o mesmo do teto de bytes; o que muda é o custo, e
  // é isso que se observa: nenhuma chamada a `RegExp.prototype.test` (a regex e o `isBlank`
  // do filtro) nem a `JSON.stringify`, contadas logo depois da chamada (a recusa é síncrona).
  async function medir(proposta: Record<string, unknown>) {
    const regex = vi.spyOn(RegExp.prototype, 'test');
    const stringify = vi.spyOn(JSON, 'stringify');
    const add = vi.fn(async () => undefined);
    try {
      const pendente = handleEnqueueMessage(msg(proposta as unknown as ContentProposal), { url: TAB }, add);
      const custo = { regex: regex.mock.calls.length, stringify: stringify.mock.calls.length };
      return { stored: await pendente, adds: add.mock.calls.length, ...custo };
    } finally {
      regex.mockRestore();
      stringify.mockRestore();
    }
  }
  const grande = (n = MAX_PROPOSAL_BYTES + 1) => 'x'.repeat(n);

  it('campos crus passando do teto (um só, ou a soma de vários): false sem regex, sem stringify e sem add', async () => {
    const casos: Array<[string, Record<string, unknown>]> = [
      ['password sozinha', body({ password: grande() })],
      ['username sozinho', body({ username: grande() })],
      ['notes sozinhas', body({ notes: grande() })],
      ['site sozinho', body({ site: grande() })],
      ['url sozinha', body({ url: grande() })],
      [
        'soma de username e notes',
        body({ username: grande(MAX_PROPOSAL_BYTES / 2 + 1), notes: grande(MAX_PROPOSAL_BYTES / 2) }),
      ],
      ['soma de site e url', body({ site: grande(MAX_PROPOSAL_BYTES / 2 + 1), url: grande(MAX_PROPOSAL_BYTES / 2) })],
      // Limite +1: a soma é exatamente MAX + 1 (os outros campos vazios).
      ['soma exatamente MAX + 1', body({ site: '', url: '', username: '', notes: '', password: grande() })],
      // A soma cruza o topo e a passkey (16384 + 16385 = MAX + 1).
      [
        'soma do topo com a passkey',
        body({
          site: '',
          url: '',
          notes: '',
          username: grande(16_384),
          password: '',
          passkey: passkey({ rp_id: '', credential_id_b64: '', user_handle_b64: '', private_key_hex: 'a'.repeat(16_385) }),
        }),
      ],
      ...(['rp_id', 'credential_id_b64', 'user_handle_b64', 'private_key_hex'] as const).map(
        (campo): [string, Record<string, unknown>] => [
          `passkey.${campo}`,
          body({ password: '', passkey: passkey({ [campo]: 'a'.repeat(MAX_PROPOSAL_BYTES + 1) }) }),
        ],
      ),
    ];
    const errados: string[] = [];
    for (const [nome, proposta] of casos) {
      const r = await medir(proposta);
      if (r.stored !== false || r.adds !== 0 || r.regex !== 0 || r.stringify !== 0) {
        errados.push(`${nome}: stored=${r.stored} add=${r.adds} regex=${r.regex} stringify=${r.stringify}`);
      }
    }
    expect(errados).toEqual([]);
  });

  it('o pré-teto não recusa o que cabe: soma exatamente no teto segue para o filtro e o teto de bytes', async () => {
    // Premissa: a soma de unidades é exatamente MAX (site, url, username e notes vazios).
    const proposta = body({ site: '', url: '', username: '', notes: '', password: grande(MAX_PROPOSAL_BYTES) });
    const soma = ['site', 'url', 'username', 'password', 'notes'].reduce((n, k) => n + String(proposta[k]).length, 0);
    expect(soma).toBe(MAX_PROPOSAL_BYTES);
    const r = await medir(proposta);
    // O pré-teto (`>`) deixou passar: o filtro (regex) e o `stringify` rodaram. Quem recusa
    // é o teto de bytes, porque o saneado leva `site` e `url` da aba, e o `add` não é chamado.
    expect(r.regex).toBeGreaterThan(0);
    expect(r.stringify).toBeGreaterThan(0);
    expect(r.stored).toBe(false);
    expect(r.adds).toBe(0);
  });

  it('imprime o tamanho de uma proposta de FIXTURE de passkey e de senha (medição, não asserção; não é uma captura real)', () => {
    const passkeyReal = body({ password: '', passkey: passkey() });
    console.log(
      `P128a tamanho (bytes): passkey=${tamanhoDa(passkeyReal)} senha=${tamanhoDa(comSenha('senha-de-exemplo'))} teto=${MAX_PROPOSAL_BYTES}`,
    );
    expect(tamanhoDa(passkeyReal)).toBeLessThan(MAX_PROPOSAL_BYTES);
  });
});
