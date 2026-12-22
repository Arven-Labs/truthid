// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET_AUTOFILL_CREDENTIAL_MESSAGE, GET_MATCHING_ENTRIES_MESSAGE } from './messages';
import { attachAutofillIconIfMatches } from './overlay';

// P133 (b)(4) (Sessão 304): o background decide o host pelo `sender.url`; o corpo da
// pergunta não leva `hostname`. Este arquivo é novo: o overlay não tinha teste.

const ENTRY = { id: 'a', site: 'example.com', url: '', username: 'maria' };
const OTHER = { id: 'b', site: 'example.com', url: '', username: 'joao' };
// Diferente do usuário da lista, para o teste ver de onde o campo foi preenchido.
const CREDENTIAL = { username: 'joao@example.com', password: 'pw' };
const UNAVAILABLE =
  'This entry is no longer available. Open TruthID to load your vault again, then reload this page.';

/**
 * Abre o menu do ícone e clica na entrada. A raiz é `closed`: o teste a captura na criação.
 * `credential` responde o pedido do clique.
 */
async function clickEntry(credential: () => Promise<unknown>) {
  let root: ShadowRoot | undefined;
  const original = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    root = original.call(this, init);
    return root;
  });
  // Sem `async`: o `sendMessage` de uma extensão recarregada lança na hora, dentro do clique.
  const sendMessage = vi.fn((message: { type: string }) =>
    message.type === GET_MATCHING_ENTRIES_MESSAGE
      ? Promise.resolve({ entries: [ENTRY, OTHER] })
      : credential(),
  );
  globalThis.chrome = {
    runtime: { sendMessage, getURL: (path: string) => path },
  } as unknown as typeof chrome;
  const fields = buildFields();

  await attachAutofillIconIfMatches(fields.passwordField, fields.usernameField);
  root!.querySelector<HTMLButtonElement>('.icon')!.click();
  // A SEGUNDA entrada: o pedido tem de levar o id da clicada, não o da primeira.
  root!.querySelectorAll<HTMLElement>('.dropdown-item')[1].click();

  return { ...fields, sendMessage, menu: () => root!.querySelector('.dropdown')?.textContent };
}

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
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    document.documentElement.querySelectorAll(':scope > div').forEach((el) => el.remove());
    // @ts-expect-error -- só existe em teste
    delete globalThis.chrome;
  });

  it('a pergunta ao background por entradas não leva hostname no corpo (premissa: com entrada, o ícone nasce)', async () => {
    const fakeChrome = buildFakeChrome([ENTRY]);
    globalThis.chrome = fakeChrome as unknown as typeof chrome;
    const { passwordField, usernameField } = buildFields();

    await attachAutofillIconIfMatches(passwordField, usernameField);

    expect(fakeChrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(fakeChrome.runtime.sendMessage.mock.calls[0]).toStrictEqual([{ type: GET_MATCHING_ENTRIES_MESSAGE }]);
    expect(document.documentElement.querySelectorAll(':scope > div')).toHaveLength(1);
  });

  it('no clique, pede a senha pelo id e preenche com a resposta (P149)', async () => {
    const page = await clickEntry(async () => ({ credential: CREDENTIAL }));

    await vi.waitFor(() => expect(page.passwordField.value).toBe('pw'));
    expect(page.usernameField.value).toBe('joao@example.com');
    expect(page.sendMessage.mock.calls[1]).toStrictEqual([
      { type: GET_AUTOFILL_CREDENTIAL_MESSAGE, id: 'b' },
    ]);
    expect(page.menu()).toBeUndefined();
  });

  it.each([
    ['o background recusa', async () => ({ credential: null })],
    ['o background não responde', async () => undefined],
    [
      'o envio falha',
      async () => {
        throw new Error('context invalidated');
      },
    ],
    [
      'o envio lança na hora (extensão recarregada)',
      () => {
        throw new Error('Extension context invalidated.');
      },
    ],
  ])('se %s, não preenche nada e avisa no menu (P149)', async (_, credential) => {
    const page = await clickEntry(credential);

    await vi.waitFor(() => expect(page.menu()).toBe(UNAVAILABLE));
    expect(page.passwordField.value).toBe('');
    expect(page.usernameField.value).toBe('');
  });

  it('sem entradas na resposta, nenhum ícone nasce', async () => {
    const fakeChrome = buildFakeChrome([]);
    globalThis.chrome = fakeChrome as unknown as typeof chrome;
    const { passwordField, usernameField } = buildFields();

    await attachAutofillIconIfMatches(passwordField, usernameField);

    expect(document.documentElement.querySelectorAll(':scope > div')).toHaveLength(0);
  });
});
