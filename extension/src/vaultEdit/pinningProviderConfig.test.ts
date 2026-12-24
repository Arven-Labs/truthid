import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  loadPinningProviderConfig,
  restrictLocalStorageAccess,
  savePinningProviderConfig,
} from './pinningProviderConfig';

function inMemoryChromeStorage(): void {
  const store: Record<string, unknown> = {};
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        },
        remove: async (key: string) => {
          delete store[key];
        },
      },
    },
  };
}

beforeEach(() => {
  inMemoryChromeStorage();
});

afterEach(() => {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
});

describe('pinningProviderConfig', () => {
  it('devolve null quando nada foi salvo', async () => {
    expect(await loadPinningProviderConfig()).toBeNull();
  });

  it('salva e recupera o endpoint', async () => {
    await savePinningProviderConfig('http://192.168.1.53:5001');
    expect(await loadPinningProviderConfig()).toEqual({
      kuboEndpointUrl: 'http://192.168.1.53:5001',
    });
  });

  it('trima espaços', async () => {
    await savePinningProviderConfig('  http://192.168.1.53:5001  ');
    expect(await loadPinningProviderConfig()).toEqual({
      kuboEndpointUrl: 'http://192.168.1.53:5001',
    });
  });

  it('salvar string vazia remove a config', async () => {
    await savePinningProviderConfig('http://192.168.1.53:5001');
    await savePinningProviderConfig('  ');
    expect(await loadPinningProviderConfig()).toBeNull();
  });
});

// P141: o endereço do Kubo mora nessa área, e um content script não pode trocá-lo.
describe('restrictLocalStorageAccess (P141)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restringe a área aos contextos da própria extensão', async () => {
    const setAccessLevel = vi.fn(async (_options: { accessLevel: string }) => undefined);
    const area = { setAccessLevel };

    await restrictLocalStorageAccess(area);

    expect(setAccessLevel.mock.calls).toEqual([[{ accessLevel: 'TRUSTED_CONTEXTS' }]]);
    // Chamado como método da área: solta, a função nativa do navegador perderia o `this`.
    expect(setAccessLevel.mock.contexts[0]).toBe(area);
  });

  it('não lança nem avisa onde o navegador não tem setAccessLevel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(restrictLocalStorageAccess({})).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('avisa no console, sem propagar, quando o navegador recusa', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const setAccessLevel = vi.fn(async () => {
      throw new Error('recusado');
    });

    await expect(restrictLocalStorageAccess({ setAccessLevel })).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([
      ['TruthID: falha ao restringir o storage.local às páginas da extensão.'],
    ]);
  });

  // A fiação: `background.ts` só é importado por `backgroundListeners.test.ts`; este teste lê o texto dele.
  it('o background restringe o storage.local logo no início, uma única vez', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../entrypoints/background.ts', import.meta.url)),
      'utf8',
    ).replace(/^\s*\/\/.*$/gm, '');

    expect(source).toMatch(
      /defineBackground\(\(\) => \{\s*void restrictLocalStorageAccess\(chrome\.storage\.local\);/,
    );
    expect(source.match(/restrictLocalStorageAccess\(/g)).toHaveLength(1);
  });
});
