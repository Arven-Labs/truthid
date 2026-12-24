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
