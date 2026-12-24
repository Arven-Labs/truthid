import { describe, expect, it, vi } from 'vitest';
import { respondOnce } from './respondOnce';

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// P157: o contrato do helper que os listeners de resposta do background usam.
describe('respondOnce (P157)', () => {
  it('work resolve: retorna true e responde o valor uma vez', async () => {
    const sendResponse = vi.fn();

    expect(respondOnce(async () => 'ok', 'fallback', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['ok']]);
  });

  it('work roda de forma síncrona e valor não-Promise é respondido uma vez (não síncrono)', async () => {
    const sendResponse = vi.fn();
    let called = false;

    expect(
      respondOnce(
        () => {
          called = true;
          return 'ok';
        },
        'fallback',
        sendResponse,
      ),
    ).toBe(true);
    expect(called).toBe(true);
    expect(sendResponse).not.toHaveBeenCalled();
    await settle();

    expect(sendResponse.mock.calls).toEqual([['ok']]);
  });

  it('thenable hostil (getter `then` lança): responde o fallback uma vez', async () => {
    const sendResponse = vi.fn();
    const hostile = {
      get then(): never {
        throw new Error('getter');
      },
    } as unknown as Promise<string>;

    expect(respondOnce(() => hostile, 'fallback', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['fallback']]);
  });

  it('thenable que resolve e depois rejeita: responde só o primeiro valor', async () => {
    const sendResponse = vi.fn();
    const thenable = {
      then(resolve: (value: string) => void, reject: (reason?: unknown) => void) {
        resolve('primeiro');
        reject(new Error('depois'));
      },
    } as unknown as Promise<string>;

    expect(respondOnce(() => thenable, 'fallback', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['primeiro']]);
  });

  it('Promise nativa com constructor adulterado (Promise.resolve lança): responde o fallback uma vez', async () => {
    const sendResponse = vi.fn();
    const poisoned = Promise.resolve('ok');
    Object.defineProperty(poisoned, 'constructor', {
      get() {
        throw new Error('constructor');
      },
    });

    expect(respondOnce(() => poisoned, 'fallback', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['fallback']]);
  });

  it('sendResponse lança no caminho síncrono do fallback: retorna true, chamado uma vez', async () => {
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(
      respondOnce(
        () => {
          throw new Error('sync');
        },
        'fallback',
        sendResponse,
      ),
    ).toBe(true);
    expect(sendResponse).toHaveBeenCalledTimes(1);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('work rejeita: responde o fallback uma vez em vez de ficar mudo', async () => {
    const sendResponse = vi.fn();

    expect(
      respondOnce(
        async () => {
          throw new Error('storage');
        },
        'fallback',
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['fallback']]);
  });

  it('work lança de forma síncrona: responde o fallback uma vez e retorna true', async () => {
    const sendResponse = vi.fn();

    expect(
      respondOnce(
        () => {
          throw new Error('sync');
        },
        'fallback',
        sendResponse,
      ),
    ).toBe(true);
    expect(sendResponse.mock.calls).toEqual([['fallback']]);
    await settle();

    expect(sendResponse.mock.calls).toEqual([['fallback']]);
  });

  it('sendResponse lança no sucesso: chamado uma vez, sem propagar nem chamar de novo', async () => {
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(respondOnce(async () => 'ok', 'fallback', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });

  it('sendResponse lança no fallback: chamado uma vez, sem propagar nem chamar de novo', async () => {
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(
      respondOnce(
        async () => {
          throw new Error('storage');
        },
        'fallback',
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});
