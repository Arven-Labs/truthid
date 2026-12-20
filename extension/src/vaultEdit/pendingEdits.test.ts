import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addPendingEdit, listPendingEdits, removePendingEdits } from './pendingEdits';
import { DEFAULT_QUEUE_LIMITS, QueueFullError } from './queueLimits';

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

// P128 b (Sessão 297): `stored: true` só vale se a proposta está MESMO na fila. O
// `addPendingEdit` lia, acrescentava e gravava sem trava: duas chamadas intercaladas
// devolviam sucesso e uma proposta sumia. Aqui o storage falso cede a vez entre o
// `get` e o `set` (como o real, que é assíncrono) e pode falhar uma gravação.
function stubSlowSessionStorage(options: { failSetTimes?: number; delayMs?: number } = {}): void {
  const store: Record<string, unknown> = {};
  let falhas = options.failSetTimes ?? 0;
  const ceder = () => new Promise<void>((resolve) => setTimeout(resolve, options.delayMs ?? 0));
  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: async (key: string) => {
          const valor = key in store ? { [key]: structuredClone(store[key]) } : {};
          await ceder();
          return valor;
        },
        set: async (items: Record<string, unknown>) => {
          await ceder();
          if (falhas > 0) {
            falhas -= 1;
            throw new Error('QUOTA_BYTES');
          }
          Object.assign(store, structuredClone(items));
        },
      },
    },
  });
}

describe('addPendingEdit: gravações concorrentes', () => {
  beforeEach(() => stubSlowSessionStorage());
  afterEach(() => vi.unstubAllGlobals());

  it('três adds ao mesmo tempo: as três propostas ficam na fila', async () => {
    const [a, b, c] = await Promise.all([
      addPendingEdit(edit({ site: 'a.evil.com' })),
      addPendingEdit(edit({ site: 'bank.com', username: 'ana' })),
      addPendingEdit(edit({ site: 'b.evil.com' })),
    ]);
    const queue = await listPendingEdits();
    expect(queue.map((p) => p.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });

  it('uma rajada de 20 adds não perde nenhum', async () => {
    const feitos = await Promise.all(Array.from({ length: 20 }, (_, i) => addPendingEdit(edit({ site: `s${i}.evil.com` }))));
    const queue = await listPendingEdits();
    expect(queue).toHaveLength(20);
    expect(new Set(queue.map((p) => p.id))).toEqual(new Set(feitos.map((p) => p.id)));
  });
});

describe('addPendingEdit e removePendingEdits no mesmo contexto', () => {
  beforeEach(() => stubSlowSessionStorage());
  afterEach(() => vi.unstubAllGlobals());

  it('um remove concorrente com um add não apaga a proposta nova', async () => {
    const velha = await addPendingEdit(edit({ site: 'velha.com' }));
    // Premissa: a fila tem a proposta velha antes da corrida.
    expect((await listPendingEdits()).map((p) => p.id)).toEqual([velha.id]);
    const [, nova] = await Promise.all([removePendingEdits([velha.id]), addPendingEdit(edit({ site: 'bank.com' }))]);
    const queue = await listPendingEdits();
    expect(queue.map((p) => p.id)).toEqual([nova.id]);
  });
});

// P128 b (Sessão 297): o background desiste de GRAVAR depois de um prazo (menor que o
// do MAIN world), para não gravar tarde uma proposta cuja passkey o site já não recebeu.
describe('addPendingEdit: prazo para começar a gravar', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('prazo já vencido: rejeita e não grava', async () => {
    stubSlowSessionStorage();
    await expect(addPendingEdit(edit({ site: 'tarde.com' }), { notAfterMs: Date.now() - 1 })).rejects.toThrow();
    expect(await listPendingEdits()).toEqual([]);
  });

  it('prazo no futuro: grava normalmente', async () => {
    stubSlowSessionStorage();
    const proposta = await addPendingEdit(edit({ site: 'bank.com' }), { notAfterMs: Date.now() + 60_000 });
    expect((await listPendingEdits()).map((p) => p.id)).toEqual([proposta.id]);
  });

  it('vence enquanto espera a vez na cadeia: rejeita e não grava; a anterior grava', async () => {
    stubSlowSessionStorage({ delayMs: 40 });
    const primeira = addPendingEdit(edit({ site: 'primeira.com' }));
    // A primeira leva ~80 ms (get + set com 40 ms cada); esta vence em 10 ms.
    const segunda = addPendingEdit(edit({ site: 'bank.com' }), { notAfterMs: Date.now() + 10 });
    const [a, b] = await Promise.allSettled([primeira, segunda]);
    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('rejected');
    expect((await listPendingEdits()).map((p) => p.site)).toEqual(['primeira.com']);
  });

  it('sem prazo (popup): nunca vence, mesmo esperando na cadeia', async () => {
    stubSlowSessionStorage({ delayMs: 40 });
    const [a, b] = await Promise.all([addPendingEdit(edit({ site: 'a.com' })), addPendingEdit(edit({ site: 'b.com' }))]);
    expect((await listPendingEdits()).map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
  });
});

describe('addPendingEdit: uma gravação que falha não trava a fila', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('o add que falha rejeita, não entra na fila, e o seguinte (concorrente ou depois) funciona', async () => {
    stubSlowSessionStorage({ failSetTimes: 1 });
    const [primeiro, segundo] = await Promise.allSettled([
      addPendingEdit(edit({ site: 'falha.com' })),
      addPendingEdit(edit({ site: 'bank.com' })),
    ]);
    expect(primeiro.status).toBe('rejected');
    expect(segundo.status).toBe('fulfilled');
    const depois = await addPendingEdit(edit({ site: 'depois.com' }));
    const queue = await listPendingEdits();
    expect(queue.map((p) => p.site).sort()).toEqual(['bank.com', 'depois.com']);
    expect(queue.some((p) => p.id === depois.id)).toBe(true);
  });
});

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

// P128 a (Sessão 298): teto da fila para o que a PÁGINA posta. Quem passa `limits`
// (o background, pelo canal) pode ser recusado com `QueueFullError`; a popup chama sem
// `limits` e nunca é recusada. A fila é preenchida SEM `limits` (como a popup faria)
// para o teste não depender do teto que está provando.
describe('addPendingEdit: teto da fila (P128 a)', () => {
  beforeEach(() => stubSessionStorage());
  afterEach(() => vi.unstubAllGlobals());

  async function encher(sites: string[]): Promise<void> {
    for (const site of sites) await addPendingEdit(edit({ site }));
  }
  const mesmoSite = (n: number, site = 'a.com') => Array.from({ length: n }, () => site);
  const sitesDistintos = (n: number) => Array.from({ length: n }, (_, i) => `s${i}.com`);

  it('10 do mesmo site na fila e chega a 11ª: QueueFullError, nada é gravado', async () => {
    await encher(mesmoSite(10));
    // Premissa: a fila tem 10 e o caminho grava.
    const antes = await listPendingEdits();
    expect(antes).toHaveLength(10);

    await expect(addPendingEdit(edit({ site: 'a.com' }), { limits: DEFAULT_QUEUE_LIMITS })).rejects.toBeInstanceOf(
      QueueFullError,
    );
    expect((await listPendingEdits()).map((p) => p.id)).toEqual(antes.map((p) => p.id));
  });

  it('9 do site na fila e chega a 10ª: grava (limite exato por site)', async () => {
    await encher(mesmoSite(9));
    const nova = await addPendingEdit(edit({ site: 'a.com' }), { limits: DEFAULT_QUEUE_LIMITS });
    const fila = await listPendingEdits();
    expect(fila).toHaveLength(10);
    expect(fila.at(-1)?.id).toBe(nova.id);
  });

  it('10 do site A na fila e chega 1 do site B: grava; subdomínio também é outro site', async () => {
    await encher(mesmoSite(10, 'a.com'));
    await addPendingEdit(edit({ site: 'b.com' }), { limits: DEFAULT_QUEUE_LIMITS });
    await addPendingEdit(edit({ site: 'x.a.com' }), { limits: DEFAULT_QUEUE_LIMITS });
    expect((await listPendingEdits()).map((p) => p.site).slice(-2)).toEqual(['b.com', 'x.a.com']);
  });

  it('o ponto final do host conta como o mesmo site (a.com. e a.com)', async () => {
    await encher(mesmoSite(10, 'a.com'));
    await expect(addPendingEdit(edit({ site: 'a.com.' }), { limits: DEFAULT_QUEUE_LIMITS })).rejects.toBeInstanceOf(
      QueueFullError,
    );
    // E no sentido oposto: 10 gravados como `b.com.` bloqueiam `b.com`.
    await encher(mesmoSite(10, 'b.com.'));
    await expect(addPendingEdit(edit({ site: 'b.com' }), { limits: DEFAULT_QUEUE_LIMITS })).rejects.toBeInstanceOf(
      QueueFullError,
    );
  });

  it('50 na fila (de sites distintos) e chega a 51ª: QueueFullError', async () => {
    await encher(sitesDistintos(50));
    expect(await listPendingEdits()).toHaveLength(50);
    await expect(addPendingEdit(edit({ site: 'novo.com' }), { limits: DEFAULT_QUEUE_LIMITS })).rejects.toBeInstanceOf(
      QueueFullError,
    );
    expect(await listPendingEdits()).toHaveLength(50);
  });

  it('49 na fila e chega a 50ª: grava (limite exato do total)', async () => {
    await encher(sitesDistintos(49));
    await addPendingEdit(edit({ site: 'novo.com' }), { limits: DEFAULT_QUEUE_LIMITS });
    expect(await listPendingEdits()).toHaveLength(50);
  });

  it('a popup (sem limits) grava mesmo com a fila cheia', async () => {
    await encher(sitesDistintos(50));
    await addPendingEdit(edit({ site: 'popup.com' }));
    expect(await listPendingEdits()).toHaveLength(51);
  });

  // Nenhum código de produção alcança isto hoje (o canal remove o `targetEntryId` e a popup
  // não passa `limits`); prende a ordem filtro-depois-contagem para quem passar a juntar os dois.
  it('uma edição que SUBSTITUI uma entrada não cresce a fila: passa mesmo com 50 (contagem depois do filtro)', async () => {
    await encher(sitesDistintos(49));
    await addPendingEdit(edit({ site: 'alvo.com', targetEntryId: 'e1' }));
    expect(await listPendingEdits()).toHaveLength(50);
    await addPendingEdit(edit({ site: 'alvo.com', targetEntryId: 'e1', password: 'v2' }), {
      limits: DEFAULT_QUEUE_LIMITS,
    });
    const fila = await listPendingEdits();
    expect(fila).toHaveLength(50);
    expect(fila.at(-1)?.password).toBe('v2');
  });

  it('depois de uma recusa por teto a cadeia continua funcionando', async () => {
    await encher(mesmoSite(10));
    const [recusada, aceita] = await Promise.allSettled([
      addPendingEdit(edit({ site: 'a.com' }), { limits: DEFAULT_QUEUE_LIMITS }),
      addPendingEdit(edit({ site: 'b.com' }), { limits: DEFAULT_QUEUE_LIMITS }),
    ]);
    expect(recusada.status).toBe('rejected');
    expect((recusada as PromiseRejectedResult).reason).toBeInstanceOf(QueueFullError);
    expect(aceita.status).toBe('fulfilled');
  });
});
