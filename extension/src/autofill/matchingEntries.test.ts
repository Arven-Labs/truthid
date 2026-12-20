import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { VaultEntry } from '../session/sessionState';
import { entriesForAutofill, handleGetMatchingEntries } from './matchingEntries';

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

const VISIBLE_KEYS = ['id', 'site', 'url', 'username', 'password', 'notes', 'profiles'];

describe('entriesForAutofill: o content script não recebe a passkey', () => {
  it('entrada de senha com passkey para o hostname volta sem a chave passkey (premissa: a entrada volta)', () => {
    const result = entriesForAutofill([withPasskey('a', 'bank.com')], 'bank.com');
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect(result[0].password).toBe('pw-a');
    expect('passkey' in result[0]).toBe(false);
  });

  it('entrada só de passkey (sem senha) também volta sem a chave passkey', () => {
    const result = entriesForAutofill([withPasskey('p', 'bank.com', { username: 'maria', password: '' })], 'bank.com');
    expect(result.map((e) => e.id)).toEqual(['p']);
    expect('passkey' in result[0]).toBe(false);
  });

  it('o conjunto exato de chaves devolvidas é o da VaultEntry menos passkey', () => {
    const [first] = entriesForAutofill([withPasskey('a', 'bank.com')], 'bank.com');
    expect(Object.keys(first).sort()).toEqual([...VISIBLE_KEYS].sort());
  });

  it('a resposta serializada não traz a chave privada, o id da credencial, o user handle nem o rp_id', () => {
    const response = JSON.stringify({ entries: entriesForAutofill([withPasskey('a', 'bank.com')], 'bank.com') });
    expect(response).toContain('pw-a');
    expect(response).not.toContain(PRIVATE_KEY_HEX);
    expect(response).not.toContain('cred-a');
    expect(response).not.toContain('handle-a');
    expect(response).not.toContain('rp-bank.com');
  });

  it('a entrada recebida continua com a passkey (a função não altera o que o background guarda)', () => {
    const original = withPasskey('a', 'bank.com');
    entriesForAutofill([original], 'bank.com');
    expect(original.passkey?.private_key_hex).toBe(PRIVATE_KEY_HEX);
  });

  // A fiação: `background.ts` não é importado por nenhum teste (ele registra listeners do
  // `chrome` ao carregar). O teste lê o texto do handler e prova só que ele chama a função;
  // não prova que o handler roda nem o que o navegador entrega.
  it('o handler de GET_MATCHING_ENTRIES no background responde por handleGetMatchingEntries com o sender, sem ler o hostname do corpo', () => {
    const source = readFileSync(fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)), 'utf8');
    const start = source.indexOf('if (message?.type !== GET_MATCHING_ENTRIES_MESSAGE) return;');
    expect(start).toBeGreaterThan(-1);
    const listener = source.slice(source.lastIndexOf('chrome.runtime.onMessage.addListener(', start), start);
    const block = source.slice(start, source.indexOf('return true;', start)).replace(/\/\/.*$/gm, '');
    expect(listener).toContain(', sender, sendResponse)');
    expect(listener).not.toMatch(/\bhostname\b/);
    expect(block).toContain('await loadSession()');
    expect(block).toContain('sendResponse({ entries: handleGetMatchingEntries(sender, ');
    expect(block).not.toMatch(/\bhostname\b/);
    expect(block).not.toContain('matchesOrigin');
    expect(block).not.toContain('.filter(');
  });

  it('entrada sem passkey volta igual (caracterização)', () => {
    const plain = entry('s', 'bank.com', { url: 'https://bank.com/login' });
    expect(entriesForAutofill([plain], 'bank.com')).toEqual([plain]);
  });

  it('entrada de outro site não volta, mesmo com passkey (continua filtrando por hostname)', () => {
    const result = entriesForAutofill([withPasskey('a', 'bank.com'), withPasskey('e', 'evil.com')], 'evil.com');
    expect(result.map((e) => e.id)).toEqual(['e']);
  });

  it('hostname sem correspondência: lista vazia', () => {
    expect(entriesForAutofill([withPasskey('a', 'bank.com')], 'other.org')).toEqual([]);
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

  it('http:// continua servindo (o autofill declara http://*/*)', () => {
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

  // Limite aceito (P133, decisão do dono): quando o host do PRÓPRIO documento é um sufixo,
  // o `matchesOrigin` casa as entradas de tudo abaixo dele. Só se chega ali com DNS falso
  // (`http://com/`) ou numa página realmente hospedada no sufixo (`github.io`). O teste
  // fixa o comportamento atual; se virar recusa, ele muda de propósito.
  it('limite aceito: página cujo host é um sufixo (com, github.io) recebe as entradas de baixo (caracterização)', () => {
    const mail = entry('mail', 'mail.google.com');
    const me = entry('me', 'me.github.io');
    expect(ids('http://com/', [BANK, mail, EVIL, me])).toEqual(['bank', 'mail', 'evil']);
    expect(ids('https://github.io/', [BANK, me])).toEqual(['me']);
  });

  it('host com ponto final não casa, como o location.hostname já não casava (caracterização)', () => {
    expect(ids('https://bank.com./', [BANK])).toEqual([]);
  });

  it('a resposta continua sem a passkey', () => {
    const result = handleGetMatchingEntries({ url: 'https://bank.com/' }, [withPasskey('a', 'bank.com')]);
    expect(result.map((e) => e.id)).toEqual(['a']);
    expect('passkey' in result[0]).toBe(false);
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
