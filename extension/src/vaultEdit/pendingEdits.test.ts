import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addPendingEdit, listPendingEdits, removePendingEdits } from './pendingEdits';

// `chrome.storage.session` em memória: o vitest roda em `environment: 'node'`
// (vitest.config.ts), sem a API da extensão.
function stubSessionStorage(): void {
  const store: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
        set: async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        },
      },
    },
  });
}

function edit(
  overrides: Partial<Parameters<typeof addPendingEdit>[0]> = {},
): Parameters<typeof addPendingEdit>[0] {
  return {
    site: 'example.com',
    url: 'https://example.com',
    username: 'alice',
    password: 'pw',
    notes: '',
    ...overrides,
  };
}

describe('addPendingEdit', () => {
  beforeEach(stubSessionStorage);
  afterEach(() => vi.unstubAllGlobals());

  it('a segunda edição da mesma entrada substitui a anterior', async () => {
    const first = await addPendingEdit(edit({ targetEntryId: 'e1', password: 'old', notes: 'v1' }));
    const second = await addPendingEdit(edit({ targetEntryId: 'e1', password: 'new', notes: 'v2' }));

    const queue = await listPendingEdits();
    // Premissa: a fila tem uma única proposta da entrada e1, e é a segunda.
    expect(queue.filter((p) => p.targetEntryId === 'e1')).toHaveLength(1);
    expect(queue).toHaveLength(1);
    expect(queue[0].password).toBe('new');
    expect(queue[0].notes).toBe('v2');
    expect(queue[0].id).toBe(second.id);
    expect(second.id).not.toBe(first.id);
  });

  it('edições de entradas diferentes coexistem, na ordem em que entraram', async () => {
    await addPendingEdit(edit({ targetEntryId: 'e1', password: 'a' }));
    await addPendingEdit(edit({ targetEntryId: 'e2', password: 'b' }));

    const queue = await listPendingEdits();
    expect(queue.map((p) => [p.targetEntryId, p.password])).toEqual([
      ['e1', 'a'],
      ['e2', 'b'],
    ]);
  });

  it('a comparação do alvo é exata (espaço e caixa contam, como no celular)', async () => {
    await addPendingEdit(edit({ targetEntryId: 'e1', password: 'a' }));
    await addPendingEdit(edit({ targetEntryId: ' e1', password: 'b' }));
    await addPendingEdit(edit({ targetEntryId: 'E1', password: 'c' }));

    const queue = await listPendingEdits();
    expect(queue.map((p) => [p.targetEntryId, p.password])).toEqual([
      ['e1', 'a'],
      [' e1', 'b'],
      ['E1', 'c'],
    ]);
  });

  it('criações sem alvo coexistem (ausente e vazio)', async () => {
    await addPendingEdit(edit({ password: 'c1' }));
    await addPendingEdit(edit({ targetEntryId: '', password: 'c2' }));
    await addPendingEdit(edit({ targetEntryId: '', password: 'c3' }));

    const queue = await listPendingEdits();
    expect(queue.map((p) => p.password)).toEqual(['c1', 'c2', 'c3']);
  });

  it('substituir uma entrada não toca nas outras edições nem nas criações', async () => {
    await addPendingEdit(edit({ password: 'create' }));
    await addPendingEdit(edit({ targetEntryId: 'e1', password: 'one' }));
    await addPendingEdit(edit({ targetEntryId: 'e2', password: 'two' }));
    await addPendingEdit(edit({ targetEntryId: 'e1', password: 'one-v2' }));

    const queue = await listPendingEdits();
    expect(queue.map((p) => [p.targetEntryId, p.password])).toEqual([
      [undefined, 'create'],
      ['e2', 'two'],
      ['e1', 'one-v2'],
    ]);
  });

  it('removePendingEdits continua removendo só os ids pedidos', async () => {
    const a = await addPendingEdit(edit({ targetEntryId: 'e1' }));
    const b = await addPendingEdit(edit({ targetEntryId: 'e2' }));

    await removePendingEdits([a.id]);

    const queue = await listPendingEdits();
    expect(queue.map((p) => p.id)).toEqual([b.id]);
  });
});
