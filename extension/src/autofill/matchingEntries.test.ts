import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { VaultEntry } from '../session/sessionState';
import { entriesForAutofill } from './matchingEntries';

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
  it('o handler de GET_MATCHING_ENTRIES no background responde por entriesForAutofill, sem filtrar à mão', () => {
    const source = readFileSync(fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)), 'utf8');
    const start = source.indexOf('if (message?.type !== GET_MATCHING_ENTRIES_MESSAGE) return;');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('return true;', start));
    expect(block).toContain('await loadSession()');
    expect(block).toContain('sendResponse({ entries: entriesForAutofill(');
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
