import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { PageOrigin } from '../session/entryMatching';
import type { SessionState, VaultEntry } from '../session/sessionState';
import {
  entriesForAutofill,
  handleGetAutofillCredential,
  handleGetMatchingEntries,
  respondAutofillCredential,
  respondMatchingEntries,
} from './matchingEntries';

// P133 (b)(2): `entriesForAutofill` recebe a página inteira (host, esquema e porta efetiva).
// Os testes de campos e de host usam entradas sem esquema na `url`, que só olham o host.
const https = (hostname: string): PageOrigin => ({ hostname, protocol: 'https:', port: '443' });

// P130 (Sessão 301): a resposta de GET_MATCHING_ENTRIES vai ao content script, que
// roda dentro da página. A chave privada da passkey não pode ir junto: o autofill
// só lê site, url, username e password (overlay.ts, newCredentialCapture.ts).

const PRIVATE_KEY_HEX = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';

function entry(id: string, site: string, extra: Partial<VaultEntry> = {}): VaultEntry {
  return { id, site, url: '', username: `user-${id}`, password: `pw-${id}`, notes: '', profiles: [], ...extra };
}

function withPasskey(id: string, site: string, extra: Partial<VaultEntry> = {}): VaultEntry {
  return entry(id, site, {
    passkey: {
      rp_id: `rp-${site}`,
      credential_id_b64: `cred-${id}`,
      user_handle_b64: `handle-${id}`,
      private_key_hex: PRIVATE_KEY_HEX,
      sign_count: 3,
      created_at: 1700000000000,
    },
    ...extra,
  });
}

// P133 (b)(3) (Sessão 304): lista de inclusão. P149: a senha saiu da lista; a página a pede
// no clique, pelo `id`.
const VISIBLE_KEYS = ['id', 'site', 'url', 'username'];

const NOTE_SECRET = 'nota-secreta-do-cofre';
const PROFILE_SECRET = 'perfil-secreto-do-cofre';

// Em tempo de execução a entrada que chega do Mobile traz mais campos do que a `VaultEntry`
// do TypeScript (`vault_repository.dart:362-399`): `favorite`, `type`, `created_at`,
// `updated_at`. O fixture os monta (os valores de data são só marcadores: o Mobile manda
// segundos, `vault_repository.dart:375-376`) para o teste ver as chaves e não só o tipo.
function mobileEntry(id: string, site: string): VaultEntry {
  return {
    ...withPasskey(id, site, { notes: NOTE_SECRET, profiles: [PROFILE_SECRET] }),
    favorite: true,
    type: 'login',
    created_at: 1700000000000,
    updated_at: 1700000001000,
  } as unknown as VaultEntry;
}

describe('entriesForAutofill: o content script não recebe a passkey', () => {
  it('entrada de senha com passkey para o hostname volta sem a chave passkey (premissa: a entrada volta)', () => {
    const result = entriesForAutofill([withPasskey('a', 'bank.com')], https('bank.com'));
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect('password' in result[0]).toBe(false);
    expect('passkey' in result[0]).toBe(false);
  });

  it('entrada só de passkey (sem senha) também volta sem a chave passkey', () => {
    const result = entriesForAutofill([withPasskey('p', 'bank.com', { username: 'maria', password: '' })], https('bank.com'));
    expect(result.map((e) => e.id)).toEqual(['p']);
    expect('passkey' in result[0]).toBe(false);
  });

  it('o conjunto exato de chaves devolvidas é só id, site, url e username', () => {
    const result = entriesForAutofill([mobileEntry('a', 'bank.com')], https('bank.com'));
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect(Object.keys(result[0]).sort()).toEqual([...VISIBLE_KEYS].sort());
  });

  it('a resposta serializada não traz notes, profiles nem os campos que só o Mobile manda', () => {
    const response = JSON.stringify({ entries: entriesForAutofill([mobileEntry('a', 'bank.com')], https('bank.com')) });
    expect(response).toContain('user-a');
    expect(response).not.toContain('pw-a');
    expect(response).not.toContain(NOTE_SECRET);
    expect(response).not.toContain(PROFILE_SECRET);
    for (const field of ['notes', 'profiles', 'favorite', 'type', 'created_at', 'updated_at']) {
      expect(response).not.toContain(`"${field}"`);
    }
  });

  // P133 (b)(5): quem prova este teste é o `tsc` (passo Types do CI), não o Vitest: o
  // `@ts-expect-error` sobra como erro se `AutofillEntry` voltar a ter esses campos.
  it('o tipo AutofillEntry não tem notes, profiles nem passkey (provado pelo tsc)', () => {
    const [first] = entriesForAutofill([withPasskey('a', 'bank.com')], https('bank.com'));
    // @ts-expect-error -- `notes` não faz parte de AutofillEntry
    void first.notes;
    // @ts-expect-error -- `profiles` não faz parte de AutofillEntry
    void first.profiles;
    // @ts-expect-error -- `passkey` não faz parte de AutofillEntry
    void first.passkey;
    expect(first.id).toBe('a');
  });

  it('uma chave desconhecida que o Mobile passe a mandar também fica de fora', () => {
    const novo = { ...mobileEntry('a', 'bank.com'), campo_futuro: 'valor-futuro' } as unknown as VaultEntry;
    const result = entriesForAutofill([novo], https('bank.com'));
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect(JSON.stringify(result)).not.toContain('valor-futuro');
  });

  it('a resposta serializada não traz a chave privada, o id da credencial, o user handle nem o rp_id', () => {
    const response = JSON.stringify({ entries: entriesForAutofill([withPasskey('a', 'bank.com')], https('bank.com')) });
    expect(response).toContain('user-a');
    expect(response).not.toContain(PRIVATE_KEY_HEX);
    expect(response).not.toContain('cred-a');
    expect(response).not.toContain('handle-a');
    expect(response).not.toContain('rp-bank.com');
  });

  it('a entrada recebida continua com a passkey (a função não altera o que o background guarda)', () => {
    const original = withPasskey('a', 'bank.com');
    entriesForAutofill([original], https('bank.com'));
    expect(original.passkey?.private_key_hex).toBe(PRIVATE_KEY_HEX);
  });

  // A fiação: os testes de texto leem o listener do `background.ts` (o teste de execução
  // com import é `backgroundListeners.test.ts`). O comportamento do responder é testado abaixo.
  it('o listener de GET_MATCHING_ENTRIES chama respondMatchingEntries com loadActiveSession, sender e sendResponse', () => {
    const source = readFileSync(fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)), 'utf8');
    const start = source.indexOf('if (message?.type !== GET_MATCHING_ENTRIES_MESSAGE) return;');
    expect(start).toBeGreaterThan(-1);
    const listenerStart = source.lastIndexOf('chrome.runtime.onMessage.addListener(', start);
    const listenerEnd = source.indexOf('chrome.runtime.onMessage.addListener(', start);
    const listener = source.slice(listenerStart, listenerEnd).replace(/\/\/.*$/gm, '');
    const block = source.slice(start, listenerEnd).replace(/\/\/.*$/gm, '');
    expect(listener).toContain(', sender, sendResponse)');
    expect(listener).not.toMatch(/\bhostname\b/);
    expect(block).toContain('return respondMatchingEntries(loadActiveSession, sender, sendResponse);');
    expect(block).not.toContain('handleGetMatchingEntries(');
    expect(block).not.toMatch(/\bhostname\b/);
    expect(block).not.toContain('matchesOrigin');
    expect(block).not.toContain('.filter(');
  });

  it('entrada sem passkey volta só com os quatro campos do autofill', () => {
    const plain = entry('s', 'bank.com', { url: 'https://bank.com/login', notes: NOTE_SECRET, profiles: [PROFILE_SECRET] });
    expect(entriesForAutofill([plain], https('bank.com'))).toEqual([
      { id: 's', site: 'bank.com', url: 'https://bank.com/login', username: 'user-s' },
    ]);
  });

  it('entrada de outro site não volta, mesmo com passkey (continua filtrando por hostname)', () => {
    const result = entriesForAutofill([withPasskey('a', 'bank.com'), withPasskey('e', 'evil.com')], https('evil.com'));
    expect(result.map((e) => e.id)).toEqual(['e']);
  });

  it('hostname sem correspondência: lista vazia', () => {
    expect(entriesForAutofill([withPasskey('a', 'bank.com')], https('other.org'))).toEqual([]);
  });
});

// P133 (Sessão 302): o `hostname` do corpo da mensagem vem da página (um renderer
// comprometido manda qualquer um, até `com`); só o `sender.url`, fixado pelo navegador,
// vale. `http:` continua servindo: o content script do autofill declara `http://*/*`.
describe('handleGetMatchingEntries: o host vem do sender.url, não do corpo', () => {
  const BANK = entry('bank', 'bank.com');
  const EVIL = entry('evil', 'evil.com');
  const ids = (url: string | undefined, entries: VaultEntry[]): string[] =>
    handleGetMatchingEntries(url === undefined ? {} : { url }, entries).map((e) => e.id);

  it('https://bank.com/login devolve só a entrada de bank.com (premissa das recusas abaixo)', () => {
    expect(ids('https://bank.com/login', [BANK, EVIL])).toEqual(['bank']);
  });

  it('a página evil.com só recebe as entradas dela (o corpo da mensagem nem entra na função; quem prova que o handler o ignora é o teste do texto dele)', () => {
    expect(ids('https://evil.com/', [BANK, EVIL])).toEqual(['evil']);
  });

  it('http:// continua servindo para entrada sem esquema na url (o autofill declara http://*/*)', () => {
    expect(ids('http://bank.com/', [BANK])).toEqual(['bank']);
  });

  it('localhost com porta casa a entrada localhost', () => {
    expect(ids('http://localhost:3000/', [entry('dev', 'localhost')])).toEqual(['dev']);
  });

  it('subdomínio da página casa a entrada do domínio pai (por desenho do matchesOrigin)', () => {
    expect(ids('https://sub.bank.com/', [BANK])).toEqual(['bank']);
  });

  it('example.com não recebe a entrada de bank.com: um domínio vizinho não casa', () => {
    expect(ids('https://bank.com/', [BANK])).toEqual(['bank']);
    expect(ids('https://example.com/', [BANK])).toEqual([]);
  });

  // P133 (b), Sessão 303: quando o host do PRÓPRIO documento é um sufixo (`http://com/` por
  // DNS falso, o apex `github.io`), a página não recebe mais as entradas de tudo abaixo dele.
  it('página cujo host é um sufixo (com, github.io) não recebe as entradas de baixo', () => {
    const mail = entry('mail', 'mail.google.com');
    const me = entry('me', 'me.github.io');
    expect(ids('https://bank.com/', [BANK, mail, EVIL, me])).toEqual(['bank']);
    expect(ids('http://com/', [BANK, mail, EVIL, me])).toEqual([]);
    expect(ids('https://github.io/', [BANK, me])).toEqual([]);
    expect(ids('https://me.github.io/', [BANK, me])).toEqual(['me']);
  });

  // P133 (Sessão 337): a entrada cujo host É um sufixo público (`github.io`) fica na igualdade
  // e não é entregue a outra página abaixo dele (`evil.github.io`, de outro dono).
  it('a entrada do próprio sufixo público (github.io) não vai para outra página abaixo dele (evil.github.io)', () => {
    const sufixo = entry('sufixo', 'github.io');
    expect(ids('https://github.io/', [BANK, sufixo])).toEqual(['sufixo']);
    expect(ids('https://evil.github.io/', [BANK, sufixo])).toEqual([]);
    expect(ids('https://sub.bank.com/', [BANK, sufixo])).toEqual(['bank']);
  });

  // P159 (Sessão 338): a regra 2 (`www.X` ↔ `X`) também consulta a PSL; a página do sufixo
  // público (`github.io`) não recebe a entrada `www.github.io`, e a página registrável recebe.
  it('a entrada www.github.io não vai para a página github.io; www.bank.com continua indo para bank.com', () => {
    const gh = entry('wgh', 'www.github.io');
    expect(ids('https://github.io/', [BANK, gh])).toEqual([]);
    expect(ids('https://www.github.io/', [BANK, gh])).toEqual(['wgh']);
    expect(ids('https://bank.com/', [BANK, entry('wb', 'www.bank.com')])).toEqual(['bank', 'wb']);
  });

  it('host com ponto final não casa, como o location.hostname já não casava (caracterização)', () => {
    expect(ids('https://bank.com./', [BANK])).toEqual([]);
  });

  it('a resposta continua sem a passkey', () => {
    const result = handleGetMatchingEntries({ url: 'https://bank.com/' }, [withPasskey('a', 'bank.com')]);
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect('passkey' in result[0]).toBe(false);
  });

  it('a resposta do handler também traz só os quatro campos (a lista de inclusão vale pelo caminho do sender)', () => {
    const result = handleGetMatchingEntries({ url: 'https://bank.com/' }, [mobileEntry('a', 'bank.com')]);
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect(Object.keys(result[0]).sort()).toEqual([...VISIBLE_KEYS].sort());
  });

  // P133 (b)(1), Sessão 305: o `hasExistingMatch` da captura lê esta resposta (o fake dele não
  // filtra por host), então é aqui que se prova a ENTREGA: a entrada capturada em `www.bank.com`
  // chega na página `bank.com`, e uma entrada `com` não chega a ninguém abaixo. "Sem proposta
  // duplicada" é a composição com `hasExistingMatch` (compara só o usuário, `newCredentialCapture.ts:22`),
  // lida, não provada por teste.
  it('a entrada capturada em www.bank.com é entregue na página bank.com (o que o hasExistingMatch lê)', () => {
    const capturada = entry('w', 'www.bank.com');
    expect(handleGetMatchingEntries({ url: 'https://www.bank.com/' }, [capturada]).map((e) => e.id)).toEqual(['w']);
    expect(handleGetMatchingEntries({ url: 'https://bank.com/' }, [capturada]).map((e) => e.id)).toEqual(['w']);
  });

  it('uma entrada de um rótulo só (com) não é entregue a uma página abaixo dela', () => {
    const sufixo = entry('c', 'com');
    expect(handleGetMatchingEntries({ url: 'http://com/' }, [sufixo]).map((e) => e.id)).toEqual(['c']);
    expect(handleGetMatchingEntries({ url: 'https://bank.com/' }, [sufixo])).toEqual([]);
  });

  // P133 (b)(2), Sessão 307: o esquema e a porta do `sender.url` chegam à comparação. A entrada
  // capturada grava `url: location.origin` (`newCredentialCapture.ts`), então ela traz os dois.
  describe('esquema e porta do sender.url (P133 (b)(2))', () => {
    const CAPTURADA = entry('c', 'bank.com', { url: 'https://bank.com' });
    const DEV = entry('d', 'localhost', { url: 'http://localhost:3000' });
    const ANTIGA = entry('u', 'bank.com', { url: 'http://bank.com' });
    const SEM_ESQUEMA = entry('s', 'bank.com');

    it('a entrada https casa a página https, com a porta padrão escrita ou não (controles)', () => {
      expect(ids('https://bank.com/', [CAPTURADA])).toEqual(['c']);
      expect(ids('https://bank.com:443/x', [CAPTURADA])).toEqual(['c']);
      expect(ids('https://www.bank.com/', [CAPTURADA])).toEqual(['c']);
    });

    it('a entrada https NÃO é entregue a uma página http (o esquema do sender.url chega)', () => {
      expect(ids('https://bank.com/', [CAPTURADA])).toEqual(['c']);
      expect(ids('http://bank.com/', [CAPTURADA])).toEqual([]);
    });

    it('a entrada https NÃO é entregue ao mesmo host em outra porta (a porta do sender.url chega)', () => {
      expect(ids('https://bank.com/', [CAPTURADA])).toEqual(['c']);
      expect(ids('https://bank.com:8443/x', [CAPTURADA])).toEqual([]);
    });

    it('a entrada capturada em http://localhost:3000 só vale nessa porta', () => {
      expect(ids('http://localhost:3000/', [DEV])).toEqual(['d']);
      expect(ids('http://localhost:4000/', [DEV])).toEqual([]);
      expect(ids('http://localhost/', [DEV])).toEqual([]);
    });

    it('a entrada http vale na versão https com as portas padrão (upgrade)', () => {
      expect(ids('http://bank.com/', [ANTIGA])).toEqual(['u']);
      expect(ids('https://bank.com/', [ANTIGA])).toEqual(['u']);
      expect(ids('https://bank.com:8443/', [ANTIGA])).toEqual([]);
    });

    it('entrada sem esquema na url vale em qualquer esquema e porta (limite declarado)', () => {
      expect(ids('http://bank.com:8443/', [SEM_ESQUEMA])).toEqual(['s']);
      expect(ids('https://bank.com/', [SEM_ESQUEMA])).toEqual(['s']);
    });

    it('entriesForAutofill também filtra pela origem, não só pelo host', () => {
      const http: PageOrigin = { hostname: 'bank.com', protocol: 'http:', port: '80' };
      expect(entriesForAutofill([CAPTURADA], https('bank.com')).map((e) => e.id)).toEqual(['c']);
      expect(entriesForAutofill([CAPTURADA], http)).toEqual([]);
    });
  });

  it('sem sender, sem url, URL inválida ou fora de http(s): lista vazia (a entrada existia e voltaria com https)', () => {
    expect(ids('https://bank.com/', [BANK])).toEqual(['bank']);
    expect(handleGetMatchingEntries(undefined, [BANK])).toEqual([]);
    expect(ids(undefined, [BANK])).toEqual([]);
    for (const url of ['', 'not a url', 'chrome-extension://abcdef/popup.html', 'ftp://bank.com/', 'about:blank', 'file:///bank.com']) {
      expect(ids(url, [BANK]), url).toEqual([]);
    }
  });
});

// P149: a senha só sai no clique, uma por vez, e com a mesma regra de origem da lista.
describe('handleGetAutofillCredential', () => {
  const BANK = entry('bank', 'bank.com', { url: 'https://bank.com' });
  const EVIL = entry('evil', 'evil.com');
  const get = (url: string | undefined, id: unknown, entries = [BANK, EVIL]) =>
    handleGetAutofillCredential(url === undefined ? {} : { url }, { id }, entries);

  it('a página da entrada recebe só usuário e senha', () => {
    expect(get('https://bank.com/login', 'bank')).toEqual({ username: 'user-bank', password: 'pw-bank' });
  });

  it('outra página não recebe a senha, mesmo sabendo o id', () => {
    expect(get('https://evil.com/', 'bank')).toBeNull();
    expect(get('http://bank.com/', 'bank')).toBeNull();
  });

  it('id desconhecido, ausente ou que não é texto: nada', () => {
    const semId = entry(undefined as unknown as string, 'bank.com');
    const idVazio = entry('', 'bank.com');
    for (const id of ['outro', '', undefined, 1]) {
      expect(get('https://bank.com/', id, [semId, idVazio, BANK]), String(id)).toBeNull();
    }
  });

  // O background chama o responder; a fiação é conferida pelo texto e o responder abaixo.
  it('o listener de GET_AUTOFILL_CREDENTIAL passa por respondAutofillCredential (uma resposta só, sem try/catch no listener)', () => {
    const source = readFileSync(fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)), 'utf8');
    const start = source.indexOf('if (message?.type !== GET_AUTOFILL_CREDENTIAL_MESSAGE) return;');
    expect(start).toBeGreaterThan(-1);
    const listenerStart = source.lastIndexOf('chrome.runtime.onMessage.addListener(', start);
    const listenerEnd = source.indexOf('chrome.runtime.onMessage.addListener(', start);
    const block = source.slice(listenerStart, listenerEnd).replace(/\/\/.*$/gm, '');
    expect(block).toContain('return respondAutofillCredential(loadActiveSession, sender, message, sendResponse);');
    expect(block).not.toContain('sendResponse({');
    expect(block).not.toContain('catch');
  });

  it('sem sender, sem url ou sem mensagem: nada', () => {
    expect(handleGetAutofillCredential(undefined, { id: 'bank' }, [BANK])).toBeNull();
    expect(get(undefined, 'bank')).toBeNull();
    expect(handleGetAutofillCredential({ url: 'https://bank.com/' }, undefined, [BANK])).toBeNull();
  });
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function session(entries: VaultEntry[]): SessionState {
  return {
    status: 'received',
    sessionId: 'aa'.repeat(16),
    ephemeralPrivateKeyHex: '01'.repeat(32),
    ephemeralPublicKeyHex: `02${'00'.repeat(32)}`,
    expiresAt: Date.now() + 60_000,
    entries,
  };
}

describe('respondMatchingEntries (P157)', () => {
  const BANK = entry('bank', 'bank.com', { url: 'https://bank.com/login', password: 'pw-bank' });
  const EVIL = entry('evil', 'evil.com', { url: 'https://evil.com/login', password: 'pw-evil' });

  it('responde a lista da aba vinda de loadActiveSession, só com os campos do autofill', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK, EVIL]));
    const sendResponse = vi.fn();

    expect(respondMatchingEntries(loadActiveSession, { url: 'https://bank.com/login' }, sendResponse)).toBe(true);
    await settle();

    expect(loadActiveSession).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls).toEqual([
      [
        {
          entries: [{ id: 'bank', site: 'bank.com', url: 'https://bank.com/login', username: 'user-bank' }],
        },
      ],
    ]);
  });

  it('promessa rejeitada vira { entries: [] } uma vez', async () => {
    const loadActiveSession = vi.fn(async (): Promise<SessionState | null> => {
      throw new Error('storage');
    });
    const sendResponse = vi.fn();

    expect(respondMatchingEntries(loadActiveSession, { url: 'https://bank.com/login' }, sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ entries: [] }]]);
  });

  it('lançamento síncrono vira { entries: [] } uma vez', async () => {
    const loadActiveSession = vi.fn((): Promise<SessionState | null> => {
      throw new Error('sync');
    });
    const sendResponse = vi.fn();

    expect(respondMatchingEntries(loadActiveSession, { url: 'https://bank.com/login' }, sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ entries: [] }]]);
  });

  it('sendResponse lançando é chamado uma vez só', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK]));
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(respondMatchingEntries(loadActiveSession, { url: 'https://bank.com/login' }, sendResponse)).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});

describe('respondAutofillCredential (P157)', () => {
  const BANK = entry('bank', 'bank.com', { url: 'https://bank.com/login', password: 'pw-bank' });

  it('responde usuário e senha da entrada da aba', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK]));
    const sendResponse = vi.fn();

    expect(
      respondAutofillCredential(
        loadActiveSession,
        { url: 'https://bank.com/login' },
        { id: 'bank' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ credential: { username: 'user-bank', password: 'pw-bank' } }]]);
  });

  it('promessa rejeitada vira { credential: null } uma vez', async () => {
    const loadActiveSession = vi.fn(async (): Promise<SessionState | null> => {
      throw new Error('storage');
    });
    const sendResponse = vi.fn();

    expect(
      respondAutofillCredential(
        loadActiveSession,
        { url: 'https://bank.com/login' },
        { id: 'bank' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ credential: null }]]);
  });

  it('sendResponse lançando é chamado uma vez só, sem segunda resposta pelo catch', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK]));
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(
      respondAutofillCredential(
        loadActiveSession,
        { url: 'https://bank.com/login' },
        { id: 'bank' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});
