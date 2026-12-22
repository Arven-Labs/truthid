import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { storeReceivedEntries } from './receivedEntries';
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
