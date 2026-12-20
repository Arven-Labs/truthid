import { describe, expect, it, vi } from 'vitest';
import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import {
  acceptContentProposal,
  handleEnqueueMessage,
  type ContentProposal,
} from './contentProposal';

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
    const aceitos = ['', ' ', '   ', '\t\n']
      .filter((password) => acceptContentProposal(body({ password }), TAB) !== null)
      .map((p) => JSON.stringify(p));
    expect(aceitos).toEqual([]);
  });

  it('senha vazia COM passkey é aceita', () => {
    expect(acceptContentProposal(body({ password: '', passkey: passkey() }), TAB)).not.toBeNull();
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
      ['https://example.com/', 'example.com.'],
      ['https://example.com./', 'com.'],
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

  it('caixa e IDN: o rp_id é comparado pela forma canônica do host', () => {
    const ok = (tab: string, rp: string) =>
      acceptContentProposal(body({ password: '', passkey: passkey({ rp_id: rp }) }), tab) !== null;
    expect(ok('https://Example.COM/', 'EXAMPLE.com')).toBe(true);
    expect(ok('https://bücher.example/', 'bücher.example')).toBe(true);
    expect(ok('https://bücher.example/', 'bucher.example')).toBe(false);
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
      ['private_key_hex número', passkey({ private_key_hex: 1 })],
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
    expect(ok({ created_at: Number.MAX_SAFE_INTEGER })).toBe(true);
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
    expect(add).toHaveBeenCalledWith({
      site: 'example.com',
      url: 'https://example.com',
      username: 'u',
      password: 'p',
      notes: 'n',
    });
  });

  it('proposta recusada ou sender sem url: add não é chamado', () => {
    const add = vi.fn(async () => undefined);
    const vazia = body({ password: '' }) as unknown as ContentProposal;
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: vazia }, { url: TAB }, add);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, {}, add);
    handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, undefined, add);
    expect(add).not.toHaveBeenCalled();
  });

  it('add que falha não deixa rejeição sem tratamento', async () => {
    // `process` não tem tipo aqui (sem @types/node direto); o runner do vitest é Node.
    const proc = (globalThis as unknown as {
      process: { on: (e: string, f: () => void) => void; off: (e: string, f: () => void) => void };
    }).process;
    const unhandled = vi.fn();
    proc.on('unhandledRejection', unhandled);
    try {
      const add = vi.fn(() => Promise.reject(new Error('storage cheio')));
      handleEnqueueMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: valida() }, { url: TAB }, add);
      await new Promise((r) => setTimeout(r, 20));
      expect(add).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      proc.off('unhandledRejection', unhandled);
    }
  });
});

// Medição da etapa 0 (commit anterior): sai no commit da correção.
describe('handleEnqueueMessage, comportamento anterior à correção', () => {
  it('uma proposta forjada pela página chega à fila como foi escrita', () => {
    const forged: ContentProposal = {
      site: 'banco.com',
      url: 'https://banco.com',
      username: 'vitima',
      password: 'senha-do-atacante',
      notes: '',
      targetEntryId: 'e1',
    };
    const add = vi.fn(async () => undefined);

    handleEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: forged },
      { url: 'https://example.com/login' },
      add,
    );

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(forged);
  });
});
