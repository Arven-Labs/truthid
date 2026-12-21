// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET_MATCHING_ENTRIES_MESSAGE } from './messages';
import { attachAutofillIconIfMatches } from './overlay';

// P133 (b)(4) (Sessão 304): o background decide o host pelo `sender.url`; o corpo da
// pergunta não leva `hostname`. Este arquivo é novo: o overlay não tinha teste.

const ENTRY = { id: 'a', site: 'example.com', url: '', username: 'maria', password: 'pw' };

function buildFakeChrome(entries: unknown[]) {
  const sendMessage = vi.fn(async () => ({ entries }));
  return { runtime: { sendMessage, getURL: (path: string) => path } };
}

function buildFields(): { passwordField: HTMLInputElement; usernameField: HTMLInputElement } {
  const usernameField = document.createElement('input');
  const passwordField = document.createElement('input');
  passwordField.type = 'password';
  document.body.append(usernameField, passwordField);
  return { passwordField, usernameField };
}

describe('attachAutofillIconIfMatches', () => {
  beforeEach(() => {
    vi.stubGlobal('location', { hostname: 'example.com', origin: 'https://example.com' });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    document.documentElement.querySelectorAll(':scope > div').forEach((el) => el.remove());
    vi.unstubAllGlobals();
    // @ts-expect-error -- só existe em teste
    delete globalThis.chrome;
  });

  it('a pergunta ao background por entradas não leva hostname no corpo (premissa: com entrada, o ícone nasce)', async () => {
    const fakeChrome = buildFakeChrome([ENTRY]);
    globalThis.chrome = fakeChrome as unknown as typeof chrome;
    const { passwordField, usernameField } = buildFields();

    await attachAutofillIconIfMatches(passwordField, usernameField);

    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(fakeChrome.runtime.sendMessage.mock.calls[0]).toEqual([{ type: GET_MATCHING_ENTRIES_MESSAGE }]);
    expect(document.documentElement.querySelectorAll(':scope > div')).toHaveLength(1);
  });

  it('sem entradas na resposta, nenhum ícone nasce', async () => {
    const fakeChrome = buildFakeChrome([]);
    globalThis.chrome = fakeChrome as unknown as typeof chrome;
    const { passwordField, usernameField } = buildFields();

    await attachAutofillIconIfMatches(passwordField, usernameField);

    expect(document.documentElement.querySelectorAll(':scope > div')).toHaveLength(0);
  });
});
