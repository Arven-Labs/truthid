// @vitest-environment jsdom
// P150: com o popup aberto, o cofre não pode continuar na tela depois do prazo. O teste monta o
// `index.html` real e importa `popup/main.ts` com um `chrome` falso e relógio falso.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../session/sessionState';
import en from '../../public/_locales/en/messages.json';
import es from '../../public/_locales/es/messages.json';
import pt from '../../public/_locales/pt/messages.json';
import zhCN from '../../public/_locales/zh_CN/messages.json';

vi.mock('wxt/browser', () => ({
  browser: {
    i18n: { getUILanguage: () => 'en' },
    runtime: { getManifest: () => ({ version: '0.0.0' }) },
    tabs: { create: vi.fn() },
  },
}));
vi.mock('../updateCheck', () => ({ checkForUpdate: async () => null }));
vi.mock('./renderQr', () => ({ renderQrToCanvas: vi.fn(async () => {}) }));

const NOW = 1_000_000;
const EXPIRED_TEXT = 'Your session expired. Scan this new QR code.';

const VAULT: SessionState = {
  status: 'received',
  sessionId: 'a'.repeat(32),
  ephemeralPrivateKeyHex: '01'.repeat(32),
  ephemeralPublicKeyHex: '02'.repeat(33),
  expiresAt: NOW + 60_000,
  entries: [
    {
      id: '1',
      site: 'bank.com',
      url: '',
      username: 'maria',
      password: 'segredo-da-maria',
      notes: '',
      profiles: [],
    },
  ],
};

let session: Record<string, unknown>;

function area(data: Record<string, unknown>) {
  return {
    get: vi.fn(async (key: string) => (key in data ? { [key]: data[key] } : {})),
    set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(data, values)),
    remove: vi.fn(async (key: string) => void delete data[key]),
  };
}

const KEY = 'truthid_vault_session';
const stored = () => session[KEY] as SessionState;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const pageText = () => document.body.textContent ?? '';

async function openPopup(state: SessionState): Promise<void> {
  session = { [KEY]: state };
  globalThis.chrome = {
    storage: { session: area(session), local: area({}) },
    runtime: {
      sendMessage: vi.fn(async () => undefined),
      onMessage: { addListener: vi.fn() },
    },
    alarms: { create: vi.fn() },
  } as unknown as typeof chrome;
  await import('../../entrypoints/popup/main');
  await vi.advanceTimersByTimeAsync(0);
}

/** O prazo passa e o popup tem um segundo para notar. */
async function expire(): Promise<void> {
  vi.setSystemTime(VAULT.expiresAt);
  await vi.advanceTimersByTimeAsync(1_000);
}

describe('popup aberto no vencimento da sessão (P150)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // No jsdom o `import.meta.url` não é `file:`; o caminho sai do `__dirname`.
    const html = readFileSync(resolve(__dirname, '../../entrypoints/popup/index.html'), 'utf8');
    document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
  });

  afterEach(() => {
    vi.useRealTimers();
    // @ts-expect-error -- só existe em teste
    delete globalThis.chrome;
  });

  it('antes do prazo o cofre fica na tela; no prazo sai e entra um QR novo com o aviso', async () => {
    await openPopup(VAULT);
    await vi.advanceTimersByTimeAsync(59_000);
    expect($('#vault-view').hidden).toBe(false);
    expect($('#vault-list').textContent).toContain('maria');

    await expire();

    expect($('#vault-view').hidden).toBe(true);
    expect($('#pairing-view').hidden).toBe(false);
    expect($('#vault-list').children).toHaveLength(0);
    expect(pageText()).not.toContain('maria');
    expect($('#status-text').textContent).toBe(EXPIRED_TEXT);
    expect(stored().status).toBe('showingQr');
    expect(stored().sessionId).not.toBe(VAULT.sessionId);
    expect(stored().entries).toBeUndefined();
  });

  it('o detalhe aberto e a busca são apagados', async () => {
    await openPopup(VAULT);
    $<HTMLInputElement>('#vault-search').value = 'bank';
    $('.vault-row').click();
    expect($('#entry-detail-view').hidden).toBe(false);
    expect($('#entry-detail-view').textContent).toContain('maria');

    await expire();

    expect($('#entry-detail-view').hidden).toBe(true);
    expect($('#entry-detail-view').children).toHaveLength(0);
    expect($<HTMLInputElement>('#vault-search').value).toBe('');
    expect($('#pairing-view').hidden).toBe(false);
  });

  it('o formulário com senha digitada é apagado', async () => {
    await openPopup(VAULT);
    $('#new-entry-button').click();
    const input = $<HTMLInputElement>('#password-input');
    input.value = 'digitado';
    expect($('#entry-form-view').hidden).toBe(false);

    await expire();

    expect($('#entry-form-view').hidden).toBe(true);
    expect($('#entry-form-view').children).toHaveLength(0);
    expect($('#pairing-view').hidden).toBe(false);
  });

  it('quem está nas configurações continua nelas, e o voltar leva ao QR', async () => {
    await openPopup(VAULT);
    expect($('#vault-list').textContent).toContain('maria');
    $('#settings-button').click();

    await expire();

    expect($('#settings-view').hidden).toBe(false);
    expect($('#vault-list').children).toHaveLength(0);
    $('#settings-back').click();
    expect($('#pairing-view').hidden).toBe(false);
    expect($('#vault-view').hidden).toBe(true);
  });

  it('não sobrescreve a sessão nova que outra janela já gravou', async () => {
    await openPopup(VAULT);
    const other: SessionState = {
      ...VAULT,
      sessionId: 'b'.repeat(32),
      expiresAt: VAULT.expiresAt + 60_000,
      entries: [{ ...VAULT.entries![0], username: 'joao' }],
    };
    session[KEY] = other;

    await expire();

    expect(stored()).toEqual(other);
    expect($('#vault-list').textContent).toContain('joao');
    expect(pageText()).not.toContain('maria');
    expect($('#vault-view').hidden).toBe(false);
  });

  it('gerar outra sessão antes do prazo também apaga o cofre da página', async () => {
    await openPopup(VAULT);
    $('.vault-row').click();
    expect($('#entry-detail-view').textContent).toContain('maria');

    $('#new-session-2').click();
    await vi.advanceTimersByTimeAsync(0);

    expect($('#pairing-view').hidden).toBe(false);
    expect($('#vault-list').children).toHaveLength(0);
    expect($('#entry-detail-view').children).toHaveLength(0);
  });

  it('trocar o idioma depois do vencimento não redesenha o cofre', async () => {
    await openPopup(VAULT);
    expect($('#vault-list').textContent).toContain('maria');
    $('#settings-button').click();
    await expire();

    const select = $<HTMLSelectElement>('#language-select');
    select.value = 'es';
    select.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(0);

    expect($('#vault-list').textContent).not.toContain('maria');
  });

  it('quem está nas propostas pendentes continua nelas', async () => {
    await openPopup(VAULT);
    expect($('#vault-list').textContent).toContain('maria');
    $('#pending-banner').click();

    await expire();

    expect($('#pending-view').hidden).toBe(false);
    expect($('#vault-list').children).toHaveLength(0);
  });

  it('com o armazenamento lento no vencimento, cria uma sessão só', async () => {
    await openPopup(VAULT);
    const area = chrome.storage.session;
    const set = vi.mocked(area.set);
    vi.mocked(area.get).mockImplementation((async (key: string) => {
      // Lê antes de esperar: senão a segunda chamada acharia a sessão que a primeira criou.
      const found = key in session ? { [key]: session[key] } : {};
      await new Promise((done) => setTimeout(done, 5_000));
      return found;
    }) as never);
    set.mockClear();

    await expire();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(set).toHaveBeenCalledTimes(1);
  });

  it('quando o QR novo também vence, o texto deixa de mandar escaneá-lo', async () => {
    await openPopup(VAULT);
    await expire();
    expect($('#status-text').textContent).toBe(EXPIRED_TEXT);
    const renewed = stored().sessionId;

    await vi.advanceTimersByTimeAsync(170_000);
    expect($('#status-text').textContent).toBe(EXPIRED_TEXT);
    await vi.advanceTimersByTimeAsync(11_000);

    expect($('#status-text').textContent).toBe(
      'This session expired — generate a new QR code.',
    );
    expect(stored().sessionId).toBe(renewed);
  });

  it('o QR ainda sem cofre não é trocado (fora do escopo)', async () => {
    const pairing: SessionState = { ...VAULT, status: 'showingQr', entries: undefined };
    await openPopup(pairing);
    const hint = $('#status-text').textContent;

    await expire();

    expect(stored()).toEqual(pairing);
    expect($('#status-text').textContent).toBe(hint);
  });

  it('o aviso existe nos quatro idiomas', () => {
    for (const dictionary of [en, es, pt, zhCN]) {
      const entry = (dictionary as Record<string, { message: string }>).statusSessionExpiredNewQr;
      expect(entry?.message).toBeTruthy();
    }
    expect((en as Record<string, { message: string }>).statusSessionExpiredNewQr?.message).toBe(
      EXPIRED_TEXT,
    );
  });
});
