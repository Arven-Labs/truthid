import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { parseVaultEntries, storeReceivedEntries } from './receivedEntries';
import type { SessionState, VaultEntry } from './sessionState';

// P140: quem recebe o cofre (busca em background ou rede local no popup) grava só se a
// sessão que pediu ainda é a do storage e não venceu.
const NOW = 1_000_000;
const ENTRIES: VaultEntry[] = [
  { id: '1', site: 's', url: 'u', username: 'n', password: 'p', notes: '', profiles: [] },
];
const SESSION: SessionState = {
  status: 'showingQr',
  sessionId: 'aa'.repeat(16),
  ephemeralPrivateKeyHex: '11',
  ephemeralPublicKeyHex: '0x22',
  expiresAt: NOW + 60_000,
};

async function store(stored: SessionState | null) {
  const saveSession = vi.fn(async (_state: SessionState) => {});
  const result = await storeReceivedEntries(SESSION.sessionId, ENTRIES, {
    loadSession: async () => stored,
    saveSession,
    now: () => NOW,
  });
  return { result, saved: saveSession.mock.calls.map(([state]) => state) };
}

const REFUSED = { result: null, saved: [] };

const VALID_ENTRY = ENTRIES[0];
const VALID_PASSKEY = {
  rp_id: 'bank.com',
  credential_id_b64: 'AAAA',
  user_handle_b64: 'BBBB',
  private_key_hex: '00'.repeat(32),
  sign_count: 0,
  created_at: 0,
};

function json(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe('parseVaultEntries (P155)', () => {
  it('aceita a lista válida e o payload do celular com extras e passkey nula', () => {
    const mobile = [
      {
        ...VALID_ENTRY,
        profiles: ['Trabalho'],
        passkey: null,
        favorite: false,
        type: 'credential',
        created_at: 1,
        updated_at: 2,
      },
    ];

    expect(parseVaultEntries(json(JSON.stringify(ENTRIES)))).toEqual(ENTRIES);
    expect(parseVaultEntries(json(JSON.stringify(mobile)))).toEqual(mobile);
  });

  it('aceita passkey completa', () => {
    const withPasskey = [{ ...VALID_ENTRY, passkey: VALID_PASSKEY }];

    expect(parseVaultEntries(json(JSON.stringify(withPasskey)))).toEqual(withPasskey);
  });

  it.each([
    ['JSON inválido', '{'],
    ['nulo', 'null'],
    ['objeto', '{}'],
    ['número', '42'],
    ['string', '"x"'],
    ['booleano', 'true'],
    ['item nulo', '[null]'],
    ['item array', '[[]]'],
    ['objeto vazio', '[{}]'],
  ])('devolve null para JSON não-lista ou item que não é objeto (%s)', (_, text) => {
    expect(parseVaultEntries(json(text))).toBeNull();
  });

  const stringFields = ['id', 'site', 'url', 'username', 'password', 'notes'];
  it.each(stringFields)('devolve null se %s não é string', (field) => {
    const entry = { ...VALID_ENTRY, [field]: 1 };

    expect(parseVaultEntries(json(JSON.stringify([entry])))).toBeNull();
  });

  it.each([
    ['profiles ausente', { ...VALID_ENTRY, profiles: undefined }],
    ['profiles string', { ...VALID_ENTRY, profiles: 'Trabalho' }],
    ['profiles com número', { ...VALID_ENTRY, profiles: [1] }],
    ['profiles com nulo', { ...VALID_ENTRY, profiles: [null] }],
    ['passkey array', { ...VALID_ENTRY, passkey: [] }],
    ['passkey vazia', { ...VALID_ENTRY, passkey: {} }],
    ['passkey string', { ...VALID_ENTRY, passkey: 'x' }],
  ])('devolve null para %s', (_, entry) => {
    expect(parseVaultEntries(json(JSON.stringify([entry])))).toBeNull();
  });

  const passkeyStringFields = ['rp_id', 'credential_id_b64', 'user_handle_b64', 'private_key_hex'];
  it.each(passkeyStringFields)('devolve null se passkey.%s não é string', (field) => {
    const entry = { ...VALID_ENTRY, passkey: { ...VALID_PASSKEY, [field]: 1 } };

    expect(parseVaultEntries(json(JSON.stringify([entry])))).toBeNull();
  });

  it.each(['sign_count', 'created_at'])('devolve null se passkey.%s não é número finito', (field) => {
    const base = JSON.stringify([{ ...VALID_ENTRY, passkey: { ...VALID_PASSKEY, [field]: 0 } }]);
    const withInfinity = base.replace(`"${field}":0`, `"${field}":1e999`);
    expect(withInfinity).toContain('1e999');
    expect(parseVaultEntries(json(withInfinity))).toBeNull();
    expect(
      parseVaultEntries(
        json(JSON.stringify([{ ...VALID_ENTRY, passkey: { ...VALID_PASSKEY, [field]: '0' } }])),
      ),
    ).toBeNull();
  });
});

describe('storeReceivedEntries (P140)', () => {
  it('grava as entradas na sessão que pediu', async () => {
    const state = { ...SESSION, status: 'received', entries: ENTRIES };

    expect(await store(SESSION)).toEqual({ result: { state, written: true }, saved: [state] });
  });

  it('não grava se a sessão foi apagada', async () => {
    expect(await store(null)).toEqual(REFUSED);
  });

  it('não grava por cima de outra sessão', async () => {
    expect(await store({ ...SESSION, sessionId: 'bb'.repeat(16) })).toEqual(REFUSED);
  });

  it.each([
    ['no instante do vencimento', NOW],
    ['depois do vencimento', NOW - 1],
  ])('não grava %s', async (_, expiresAt) => {
    expect(await store({ ...SESSION, expiresAt })).toEqual(REFUSED);
  });

  it('não devolve o cofre de uma sessão vencida que já tinha recebido', async () => {
    const expired: SessionState = { ...SESSION, status: 'received', entries: [], expiresAt: NOW };

    expect(await store(expired)).toEqual(REFUSED);
  });

  it('devolve o que já estava gravado, sem regravar', async () => {
    const received: SessionState = { ...SESSION, status: 'received', entries: [] };

    expect(await store(received)).toEqual({
      result: { state: received, written: false },
      saved: [],
    });
  });

  // `popup/main.ts` não é importável em teste: confere o texto da entrega pela rede local.
  it('o popup entrega pela mesma conferência e avisa quando a sessão não vale mais', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/popup/main.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');
    const start = source.indexOf('async function handleBlobBytes(');
    const body = source.slice(start, source.indexOf('\n}', start));

    // O popup não grava por conta própria: `saveSession` só aparece como dependência.
    expect(body.match(/saveSession/g)).toHaveLength(1);
    // Em ordem: confere, desiste se a tela já é de outra sessão, avisa na recusa, mostra.
    expect(body).toMatch(
      /storeReceivedEntries\(session\.sessionId, entries, \{\s+loadSession,\s+saveSession,\s+now: Date\.now,?\s+\}\);\s+if \(currentState\?\.sessionId !== session\.sessionId\) return;\s+if \(!stored\) \{\s+els\.statusText\.textContent = t\('statusSessionExpired'\);\s+return;\s+\}\s+currentState = stored\.state;\s+showEntries\(stored\.state\.entries \?\? \[\]\);/,
    );
  });
});
