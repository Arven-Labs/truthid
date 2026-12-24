import { sha256 } from '@noble/hashes/sha256';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState, VaultEntry } from './session/sessionState';
import {
  handleFindPasskey,
  handleSignAssertion,
  respondFindPasskey,
  type PasskeySender,
  type SignAssertionMessage,
} from './webauthnRequest';

// P127 (Sessão 296): o corpo das mensagens `WEBAUTHN_*` vem da página (qualquer
// script dela posta no canal `__truthid_webauthn__`); o `background` é o único
// contexto com o `sender` autêntico do navegador. `rpId` e `origin` do corpo não
// valem: o host e a origem saem do `sender.url`, e a passkey só assina para a
// aba (host igual ou domínio pai), em `https:` ou `localhost` (mesma regra do
// #1059, `contentProposal.ts`).

const KEY_HEX = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const CHALLENGE = Array.from({ length: 32 }, (_, i) => i + 1);

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

function entry(id: string, rpId: string, signCount = 0): VaultEntry {
  return {
    id,
    site: rpId,
    url: '',
    username: '',
    password: '',
    notes: '',
    profiles: [],
    passkey: {
      rp_id: rpId,
      credential_id_b64: b64url(`cred-${id}`),
      user_handle_b64: b64url(`user-${id}`),
      private_key_hex: KEY_HEX,
      sign_count: signCount,
      created_at: 1700000000000,
    },
  };
}

const BANK = entry('bank', 'bank.com');
const EVIL = entry('evil', 'evil.com');

// O corpo da página pode trazer `origin` (o bridge antigo o mandava): o tipo da
// mensagem não o declara, então o teste o monta por cast.
function signMessage(entryId: string, origin?: string): SignAssertionMessage {
  return { entryId, challenge: CHALLENGE, ...(origin ? { origin } : {}) } as SignAssertionMessage;
}

function clientData(json: string): { type: string; challenge: string; origin: string } {
  return JSON.parse(json) as { type: string; challenge: string; origin: string };
}

function ids(result: { matches: Array<{ entryId: string }> }): string[] {
  return result.matches.map((m) => m.entryId);
}

describe('handleFindPasskey: a passkey só aparece para a aba a que pertence', () => {
  it('aba do próprio site pedindo o próprio rpId acha a passkey (premissa)', () => {
    const result = handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://bank.com/login' }, [BANK, EVIL]);
    expect(ids(result)).toEqual(['bank']);
    expect(result.matches[0]).toEqual({ entryId: 'bank', rpId: 'bank.com', site: 'bank.com' });
  });

  it('aba evil.com pedindo rpId bank.com (o ataque do P127) não acha nada', () => {
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://evil.com/' }, [BANK, EVIL]))).toEqual([]);
  });

  it('aba evil.com que pede o próprio rpId só acha as passkeys dela', () => {
    expect(ids(handleFindPasskey({ hostname: 'evil.com' }, { url: 'https://evil.com/' }, [BANK, EVIL]))).toEqual([
      'evil',
    ]);
  });

  it('o host vem do sender.url, não da aba (iframe de evil.com dentro de bank.com)', () => {
    const sender = { url: 'https://evil.com/', tab: { url: 'https://bank.com/' } } as PasskeySender;
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, sender, [BANK]))).toEqual([]);
  });

  it('subdomínio da aba pedindo o domínio pai (app.bank.com pede bank.com) acha', () => {
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://app.bank.com/' }, [BANK]))).toEqual([
      'bank',
    ]);
  });

  it('rpId "com" numa aba bank.com não casa com as passkeys *.com', () => {
    expect(ids(handleFindPasskey({ hostname: 'com' }, { url: 'https://bank.com/' }, [BANK]))).toEqual([]);
  });

  it('limite do sufixo: aba xbank.com pedindo bank.com não acha', () => {
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://xbank.com/' }, [BANK]))).toEqual([]);
  });

  it('numa aba bank.com, a passkey de www.bank.com não aparece para rpId bank.com (rp_id diferente do pedido)', () => {
    const www = entry('www', 'www.bank.com');
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://bank.com/' }, [www]))).toEqual([]);
  });

  // P129 (Sessão 299): o `rpIdHash` da asserção é o do `rp_id` da passkey; o site
  // só aceita o do rpId que pediu. Passkey com `rp_id` diferente do pedido nunca
  // valida, então o find só a devolve quando o `rp_id` é IGUAL ao pedido.
  it('P129: aba app.bank.com pedindo app.bank.com acha só a passkey de app.bank.com, mesmo com a de bank.com antes', () => {
    const app = entry('app', 'app.bank.com');
    const result = handleFindPasskey({ hostname: 'app.bank.com' }, { url: 'https://app.bank.com/' }, [BANK, app]);
    expect(ids(result)).toEqual(['app']);
    expect(result.matches[0].rpId).toBe('app.bank.com');
  });

  it('P129: aba app.bank.com pedindo bank.com acha só a passkey de bank.com, não a de app.bank.com', () => {
    const app = entry('app', 'app.bank.com');
    const result = handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://app.bank.com/' }, [app, BANK]);
    expect(ids(result)).toEqual(['bank']);
  });

  it('P129: passkey só do domínio pai não aparece para o pedido do subdomínio, e a do subdomínio não aparece para o pedido do pai', () => {
    const app = entry('app', 'app.bank.com');
    expect(ids(handleFindPasskey({ hostname: 'app.bank.com' }, { url: 'https://app.bank.com/' }, [BANK]))).toEqual([]);
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://app.bank.com/' }, [app]))).toEqual([]);
  });

  it('P129: rp_id do cofre fora da forma canônica (Bank.com) não casa com o pedido bank.com', () => {
    const upper = entry('upper', 'Bank.com');
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://bank.com/' }, [upper]))).toEqual([]);
  });

  it('P129: ponto final no pedido não casa com a passkey sem ponto (caracterização; o sign segue só pela regra de host)', () => {
    expect(ids(handleFindPasskey({ hostname: 'bank.com.' }, { url: 'https://bank.com./' }, [BANK]))).toEqual([]);
  });

  it('rpId fora da forma canônica (maiúsculas) não casa', () => {
    expect(ids(handleFindPasskey({ hostname: 'BANK.com' }, { url: 'https://bank.com/' }, [BANK]))).toEqual([]);
  });

  it('ponto final: só vale numa aba que também tem ponto final', () => {
    const fqdn = entry('fqdn', 'bank.com.');
    expect(ids(handleFindPasskey({ hostname: 'bank.com.' }, { url: 'https://bank.com./' }, [fqdn]))).toEqual(['fqdn']);
    expect(ids(handleFindPasskey({ hostname: 'bank.com.' }, { url: 'https://bank.com/' }, [fqdn]))).toEqual([]);
  });

  it('sender sem url, url inválida ou de outro esquema (extensão): nada', () => {
    for (const sender of [undefined, {}, { url: '' }, { url: 'not a url' }, { url: 'chrome-extension://x/p.html' }]) {
      expect(ids(handleFindPasskey({ hostname: 'bank.com' }, sender, [BANK]))).toEqual([]);
    }
  });

  it('mensagem sem hostname: nada', () => {
    expect(ids(handleFindPasskey({}, { url: 'https://bank.com/' }, [BANK]))).toEqual([]);
    expect(ids(handleFindPasskey(undefined, { url: 'https://bank.com/' }, [BANK]))).toEqual([]);
  });

  it('contexto: http fora de localhost não serve (nem com IP); https (inclusive com IP) e localhost servem', () => {
    const local = entry('local', 'localhost');
    const ip = entry('ip', '127.0.0.1');
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'http://bank.com/' }, [BANK]))).toEqual([]);
    expect(ids(handleFindPasskey({ hostname: '127.0.0.1' }, { url: 'http://127.0.0.1/' }, [ip]))).toEqual([]);
    // A regra é a do #1059 (`rpIdBelongsToHost`): IP casa por igualdade, em https.
    expect(ids(handleFindPasskey({ hostname: '127.0.0.1' }, { url: 'https://127.0.0.1/' }, [ip]))).toEqual(['ip']);
    expect(ids(handleFindPasskey({ hostname: 'localhost' }, { url: 'http://localhost:3000/' }, [local]))).toEqual([
      'local',
    ]);
  });

  it('esquema que não é http(s), mesmo com host localhost, não serve', () => {
    const local = entry('local', 'localhost');
    for (const url of ['ftp://localhost/', 'ws://localhost/', 'chrome-extension://localhost/p.html']) {
      expect(ids(handleFindPasskey({ hostname: 'localhost' }, { url }, [local]))).toEqual([]);
    }
  });

  it('P156: passkey com conteúdo inválido não é oferecida no find', () => {
    const bad = entry('bank', 'bank.com');
    bad.passkey = { ...bad.passkey!, private_key_hex: 'zz' };
    expect(ids(handleFindPasskey({ hostname: 'bank.com' }, { url: 'https://bank.com/login' }, [bad]))).toEqual([]);
  });
});

describe('handleSignAssertion: assina para a origem da aba, só passkey que pertence a ela', () => {
  it('aba bank.com com a passkey de bank.com assina: origin é a da aba, mesmo com origin forjado no corpo', () => {
    const { response, updatedEntries } = handleSignAssertion(
      signMessage('bank', 'https://evil.com'),
      { url: 'https://bank.com/login?x=1' },
      [BANK, EVIL],
    );
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const data = clientData(response.clientDataJSON);
    expect(data.type).toBe('webauthn.get');
    expect(data.origin).toBe('https://bank.com');
    expect(response.credentialIdB64).toBe(b64url('cred-bank'));
    expect(response.userHandleB64).toBe(b64url('user-bank'));
    expect(updatedEntries?.find((e) => e.id === 'bank')?.passkey?.sign_count).toBe(1);
    expect(updatedEntries?.find((e) => e.id === 'evil')?.passkey?.sign_count).toBe(0);
  });

  it('sem origin no corpo também assina (a origem vem do sender), com porta preservada', () => {
    const { response } = handleSignAssertion(signMessage('bank'), { url: 'https://bank.com:8443/' }, [BANK]);
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(clientData(response.clientDataJSON).origin).toBe('https://bank.com:8443');
  });

  it('o ataque do P127: aba evil.com com entryId da passkey de bank.com é recusada e nada muda', () => {
    const entries = [BANK, EVIL];
    const result = handleSignAssertion(signMessage('bank', 'https://bank.com'), { url: 'https://evil.com/' }, entries);
    expect(result.response).toEqual({ ok: false, error: 'not-found' });
    expect(result.updatedEntries).toBeUndefined();
  });

  it('o host vem do sender.url, não da aba (iframe de evil.com dentro de bank.com)', () => {
    const sender = { url: 'https://evil.com/', tab: { url: 'https://bank.com/' } } as PasskeySender;
    expect(handleSignAssertion(signMessage('bank', 'https://bank.com'), sender, [BANK]).response).toEqual({
      ok: false,
      error: 'not-found',
    });
  });

  it('subdomínio: app.bank.com assina com a passkey de bank.com; rpIdHash é o de bank.com, origin o do subdomínio', () => {
    const { response } = handleSignAssertion(signMessage('bank', 'https://app.bank.com'), { url: 'https://app.bank.com/' }, [
      BANK,
    ]);
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.authenticatorData.slice(0, 32)).toEqual(Array.from(sha256(new TextEncoder().encode('bank.com'))));
    expect(clientData(response.clientDataJSON).origin).toBe('https://app.bank.com');
  });

  it('passkey de subdomínio (www.bank.com) não assina numa aba bank.com', () => {
    const www = entry('www', 'www.bank.com');
    expect(handleSignAssertion(signMessage('www', 'https://bank.com'), { url: 'https://bank.com/' }, [www])).toEqual({
      response: { ok: false, error: 'not-found' },
    });
  });

  it('limite do sufixo: aba xbank.com não assina com a passkey de bank.com', () => {
    expect(handleSignAssertion(signMessage('bank', 'https://xbank.com'), { url: 'https://xbank.com/' }, [BANK]).response).toEqual(
      { ok: false, error: 'not-found' },
    );
  });

  it('rp_id fora da forma canônica (maiúsculas) não assina', () => {
    const upper = entry('up', 'BANK.com');
    expect(handleSignAssertion(signMessage('up', 'https://bank.com'), { url: 'https://bank.com/' }, [upper]).response).toEqual(
      { ok: false, error: 'not-found' },
    );
  });

  it('ponto final: aba FQDN assina com origin que traz o ponto; aba sem ponto não', () => {
    const fqdn = entry('fqdn', 'bank.com.');
    const ok = handleSignAssertion(signMessage('fqdn', 'https://bank.com.'), { url: 'https://bank.com./' }, [fqdn]);
    expect(ok.response.ok).toBe(true);
    if (ok.response.ok) expect(clientData(ok.response.clientDataJSON).origin).toBe('https://bank.com.');
    expect(handleSignAssertion(signMessage('fqdn', 'https://bank.com'), { url: 'https://bank.com/' }, [fqdn]).response).toEqual(
      { ok: false, error: 'not-found' },
    );
  });

  it('esquema que não é http(s), mesmo com host localhost, não assina', () => {
    const local = entry('local', 'localhost');
    for (const url of ['ftp://localhost/', 'ws://localhost/', 'chrome-extension://localhost/p.html']) {
      expect(handleSignAssertion(signMessage('local'), { url }, [local]).response).toEqual({
        ok: false,
        error: 'not-found',
      });
    }
  });

  it('contexto: http fora de localhost não assina (nem com IP); https com IP e localhost assinam', () => {
    const local = entry('local', 'localhost');
    const ip = entry('ip', '127.0.0.1');
    const httpsIp = handleSignAssertion(signMessage('ip'), { url: 'https://127.0.0.1/' }, [ip]);
    expect(httpsIp.response.ok).toBe(true);
    if (httpsIp.response.ok) expect(clientData(httpsIp.response.clientDataJSON).origin).toBe('https://127.0.0.1');
    expect(handleSignAssertion(signMessage('bank', 'http://bank.com'), { url: 'http://bank.com/' }, [BANK]).response.ok).toBe(false);
    expect(handleSignAssertion(signMessage('ip', 'http://127.0.0.1'), { url: 'http://127.0.0.1/' }, [ip]).response.ok).toBe(false);
    const ok = handleSignAssertion(signMessage('local', 'http://localhost:3000'), { url: 'http://localhost:3000/' }, [local]);
    expect(ok.response.ok).toBe(true);
    if (ok.response.ok) expect(clientData(ok.response.clientDataJSON).origin).toBe('http://localhost:3000');
  });

  it('sender sem url, inválido ou de outro esquema: recusa', () => {
    for (const sender of [undefined, {}, { url: '' }, { url: 'not a url' }, { url: 'chrome-extension://x/p.html' }]) {
      expect(handleSignAssertion(signMessage('bank', 'https://bank.com'), sender, [BANK]).response).toEqual({
        ok: false,
        error: 'not-found',
      });
    }
  });

  it('entryId desconhecido, entrada sem passkey ou sem challenge: recusa (como antes)', () => {
    const plain: VaultEntry = { ...BANK, id: 'plain', passkey: undefined };
    const sender = { url: 'https://bank.com/' };
    expect(handleSignAssertion(signMessage('nope'), sender, [BANK]).response.ok).toBe(false);
    expect(handleSignAssertion(signMessage('plain'), sender, [plain]).response.ok).toBe(false);
    expect(handleSignAssertion({ entryId: 'bank' }, sender, [BANK]).response.ok).toBe(false);
    expect(handleSignAssertion(undefined, sender, [BANK]).response.ok).toBe(false);
  });

  it('recusa não consome sign_count: a lista de entrada fica como veio', () => {
    const entries = [entry('bank', 'bank.com', 7)];
    const result = handleSignAssertion(signMessage('bank'), { url: 'https://evil.com/' }, entries);
    expect(result.response.ok).toBe(false);
    expect(result.updatedEntries).toBeUndefined();
  });

  it('P156: escalar fora de faixa (hex válido) é recusado sem lançar e sem gravar sign_count', () => {
    const bad = entry('bank', 'bank.com');
    bad.passkey = { ...bad.passkey!, private_key_hex: '00'.repeat(32) };
    const result = handleSignAssertion(signMessage('bank'), { url: 'https://bank.com/' }, [bad]);
    expect(result).toEqual({ response: { ok: false, error: 'not-found' } });
  });

  it('P156: passkey com conteúdo inválido é revalidada no uso e recusada antes de assinar', () => {
    const bad = entry('bank', 'bank.com');
    bad.passkey = { ...bad.passkey!, credential_id_b64: 'cred-bank' };
    const result = handleSignAssertion(signMessage('bank'), { url: 'https://bank.com/' }, [bad]);
    expect(result).toEqual({ response: { ok: false, error: 'not-found' } });
  });

  it('P156: sign_count no teto u32 assina e volta a 0, então a próxima assinatura funciona', () => {
    const top = entry('bank', 'bank.com', 2 ** 32 - 1);
    const first = handleSignAssertion(signMessage('bank'), { url: 'https://bank.com/' }, [top]);
    expect(first.response.ok).toBe(true);
    expect(first.updatedEntries?.[0].passkey?.sign_count).toBe(0);
    const second = handleSignAssertion(
      signMessage('bank'),
      { url: 'https://bank.com/' },
      first.updatedEntries ?? [],
    );
    expect(second.response.ok).toBe(true);
    expect(second.updatedEntries?.[0].passkey?.sign_count).toBe(1);
  });
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function session(entries: VaultEntry[]): SessionState {
  return {
    status: 'received',
    sessionId: 'aa'.repeat(16),
    ephemeralPrivateKeyHex: '01'.repeat(32),
    ephemeralPublicKeyHex: `02${'00'.repeat(32)}`,
    expiresAt: Date.now() + 60_000,
    entries,
  };
}

describe('respondFindPasskey (P157)', () => {
  it('responde as passkeys da sessão que casam com o pedido e a aba', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK, EVIL]));
    const sendResponse = vi.fn();

    expect(
      respondFindPasskey(
        loadActiveSession,
        { hostname: 'bank.com' },
        { url: 'https://bank.com/login' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(loadActiveSession).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls).toEqual([
      [{ matches: [{ entryId: 'bank', rpId: 'bank.com', site: 'bank.com' }] }],
    ]);
  });

  it('promessa rejeitada vira { matches: [] } uma vez', async () => {
    const loadActiveSession = vi.fn(async (): Promise<SessionState | null> => {
      throw new Error('storage');
    });
    const sendResponse = vi.fn();

    expect(
      respondFindPasskey(
        loadActiveSession,
        { hostname: 'bank.com' },
        { url: 'https://bank.com/login' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ matches: [] }]]);
  });

  it('lançamento síncrono vira { matches: [] } uma vez', async () => {
    const loadActiveSession = vi.fn((): Promise<SessionState | null> => {
      throw new Error('sync');
    });
    const sendResponse = vi.fn();

    expect(
      respondFindPasskey(
        loadActiveSession,
        { hostname: 'bank.com' },
        { url: 'https://bank.com/login' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ matches: [] }]]);
  });

  it('sendResponse lançando é chamado uma vez só', async () => {
    const loadActiveSession = vi.fn(async () => session([BANK]));
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(
      respondFindPasskey(
        loadActiveSession,
        { hostname: 'bank.com' },
        { url: 'https://bank.com/login' },
        sendResponse,
      ),
    ).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});
