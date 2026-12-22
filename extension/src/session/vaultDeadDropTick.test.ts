import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1';
import { describe, expect, it, vi } from 'vitest';

import { encrypt } from '../crypto/ecies';
import { bytesToHex } from '../util/bytes';
import type { SessionState, VaultEntry } from './sessionState';
import { pollVaultDeadDropOnce } from './vaultDeadDropTick';

// P140: entre ler a sessão e gravar o que chegou há uma espera de rede (até 10 s).
const NOW = 1_000_000;
const PRIV = secp256k1.utils.randomPrivateKey();
const PUB = `0x${bytesToHex(secp256k1.getPublicKey(PRIV, true))}`;
const ENTRIES: VaultEntry[] = [
  { id: '1', site: 's', url: 'u', username: 'n', password: 'p', notes: '', profiles: [] },
];

const SESSION: SessionState = {
  status: 'showingQr',
  sessionId: 'aa'.repeat(16),
  ephemeralPrivateKeyHex: bytesToHex(PRIV),
  ephemeralPublicKeyHex: PUB,
  expiresAt: NOW + 60_000,
};

/**
 * Roda um tick. `duringFetch` troca o que está no storage enquanto a busca espera a rede;
 * `clockAfter` é a hora depois dela.
 */
async function tick(
  options: {
    before?: SessionState | null;
    duringFetch?: SessionState | null;
    clockAfter?: number;
    blob?: Uint8Array | null;
  } = {},
) {
  let stored = options.before === undefined ? SESSION : options.before;
  let clock = NOW;
  const blob =
    options.blob === undefined
      ? await encrypt(new TextEncoder().encode(JSON.stringify(ENTRIES)), PUB)
      : options.blob;
  const saveSession = vi.fn(async (state: SessionState) => {
    stored = state;
  });
  const clearAlarm = vi.fn();
  const notifyResolved = vi.fn();
  const fetchDeadDrop = vi.fn(async () => {
    if (options.duringFetch !== undefined) stored = options.duringFetch;
    if (options.clockAfter !== undefined) clock = options.clockAfter;
    return blob;
  });

  await pollVaultDeadDropOnce({
    loadSession: async () => stored,
    saveSession,
    fetchDeadDrop,
    clearAlarm,
    notifyResolved,
    now: () => clock,
  });

  return {
    stored,
    fetched: fetchDeadDrop.mock.calls.length,
    saved: saveSession.mock.calls.length,
    cleared: clearAlarm.mock.calls.length,
    notified: notifyResolved.mock.calls.length,
  };
}

// Nada gravado, ninguém avisado e o alarme de pé: ele é um só, e pode ser da sessão nova.
const UNTOUCHED = { fetched: 1, saved: 0, cleared: 0, notified: 0 };

describe('pollVaultDeadDropOnce', () => {
  it('grava as entradas, limpa o alarme e avisa o popup', async () => {
    expect(await tick()).toEqual({
      stored: { ...SESSION, status: 'received', entries: ENTRIES },
      fetched: 1,
      saved: 1,
      cleared: 1,
      notified: 1,
    });
  });

  it('não sobrescreve a sessão criada durante a busca (P140)', async () => {
    const newer = { ...SESSION, sessionId: 'bb'.repeat(16) };

    expect(await tick({ duringFetch: newer })).toEqual({ ...UNTOUCHED, stored: newer });
  });

  it('não regrava a sessão apagada durante a busca (P140)', async () => {
    expect(await tick({ duringFetch: null })).toEqual({ ...UNTOUCHED, stored: null });
  });

  it('não grava se o prazo acabou durante a busca (P140)', async () => {
    expect(await tick({ clockAfter: SESSION.expiresAt })).toEqual({
      ...UNTOUCHED,
      stored: SESSION,
    });
  });

  it('não sobrescreve o que o popup recebeu pela rede local durante a busca (P140)', async () => {
    const received: SessionState = { ...SESSION, status: 'received', entries: [] };

    expect(await tick({ duringFetch: received })).toEqual({ ...UNTOUCHED, stored: received });
  });

  it('grava por cima da sessão como ela está depois da busca', async () => {
    const current: SessionState = { ...SESSION, status: 'discovering', errorMessage: 'x' };

    expect((await tick({ duringFetch: current })).stored).toEqual({
      ...current,
      status: 'received',
      entries: ENTRIES,
    });
  });

  it('sem blob, não grava e deixa o alarme', async () => {
    expect(await tick({ blob: null })).toEqual({ ...UNTOUCHED, stored: SESSION });
  });

  it('blob que não decifra não grava e deixa o alarme', async () => {
    expect(await tick({ blob: new Uint8Array(80) })).toEqual({ ...UNTOUCHED, stored: SESSION });
  });

  it.each([
    ['sem sessão', null],
    ['sessão já recebida', { ...SESSION, status: 'received' } as SessionState],
    ['sessão vencida', { ...SESSION, expiresAt: NOW }],
  ])('%s: limpa o alarme sem buscar', async (_, before) => {
    expect(await tick({ before })).toEqual({
      stored: before,
      fetched: 0,
      saved: 0,
      cleared: 1,
      notified: 0,
    });
  });

  // `background.ts` não é importado por nenhum teste: confere o texto da fiação.
  it('o background liga o miolo ao storage de sessão, à busca e ao relógio', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/\/\/.*$/gm, '');
    const call = source.slice(source.indexOf('pollVaultDeadDropTick({'));

    expect(call.slice(0, call.indexOf('});'))).toMatch(
      /loadSession,\s+saveSession,\s+fetchDeadDrop: tryFetchDeadDrop,[\s\S]*DEAD_DROP_POLL_ALARM[\s\S]*now: Date\.now/,
    );
  });
});
