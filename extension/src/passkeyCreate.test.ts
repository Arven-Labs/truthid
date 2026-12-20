import { describe, expect, it, vi } from 'vitest';
import { decideCreate, type CreateDeps, type CreateInput } from './passkeyCreate';
import { acceptContentProposal } from './vaultEdit/contentProposal';
import { createPasskey } from './webauthn';

// P128 b (Sessão 297): o `create()` do MAIN world só entrega a passkey ao site se
// (1) o filtro do #1059 (`acceptContentProposal`, a MESMA função do background) aceita
// a proposta e (2) o background confirma que ela ficou gravada. Senão devolve `null`
// e o interceptor chama o `create` nativo. Usa o `createPasskey` real.

const CHALLENGE = new Uint8Array(32).fill(7);

function loc(href: string): CreateDeps['location'] {
  const url = new URL(href);
  return { href, origin: url.origin, hostname: url.hostname };
}

function montar(href: string, requestStore: CreateDeps['requestStore'] = async () => true) {
  const store = vi.fn(requestStore);
  const create = vi.fn(createPasskey);
  const deps: CreateDeps = { createPasskey: create, requestStore: store, location: loc(href) };
  return { deps, store, create };
}

function entrada(over: Partial<CreateInput> = {}): CreateInput {
  return { rpId: 'bank.com', userName: 'ana', challenge: CHALLENGE, ...over };
}

describe('decideCreate: caminho aceito', () => {
  it('aceita e confirma: pergunta UMA vez com a proposta crua e devolve a passkey que foi proposta', async () => {
    const { deps, store, create } = montar('https://bank.com/x');
    const passkey = await decideCreate(entrada(), deps);
    expect(passkey).not.toBeNull();
    expect(store).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ rpId: 'bank.com', challenge: CHALLENGE, origin: 'https://bank.com' });
    const proposta = store.mock.calls[0][0] as Record<string, unknown> & { passkey: Record<string, unknown> };
    expect(proposta).toMatchObject({ site: 'bank.com', url: 'https://bank.com', username: 'ana', password: '', notes: '' });
    expect(Object.keys(proposta.passkey).sort()).toEqual(
      ['created_at', 'credential_id_b64', 'private_key_hex', 'rp_id', 'sign_count', 'user_handle_b64'],
    );
    // A passkey entregue ao site é a MESMA que foi proposta ao cofre.
    expect(proposta.passkey.credential_id_b64).toBe(passkey?.credentialIdB64);
    expect(proposta.passkey.private_key_hex).toBe(passkey?.privateKeyHex);
    expect(proposta.passkey.rp_id).toBe('bank.com');
  });

  it('o gate é o do background: a proposta enviada passa em acceptContentProposal com o mesmo href', async () => {
    const { deps, store } = montar('https://bank.com/x');
    await decideCreate(entrada(), deps);
    expect(acceptContentProposal(store.mock.calls[0][0], 'https://bank.com/x')).not.toBeNull();
  });

  it('casos aceitos: domínio pai, localhost http e https', async () => {
    const casos: Array<[string, string]> = [
      ['https://login.bank.com/', 'bank.com'],
      ['http://localhost:3000/', 'localhost'],
      ['https://localhost/', 'localhost'],
    ];
    const errados: string[] = [];
    for (const [href, rpId] of casos) {
      const { deps, store } = montar(href);
      const passkey = await decideCreate(entrada({ rpId }), deps);
      if (passkey === null || store.mock.calls.length !== 1) errados.push(`${href} rp ${rpId}`);
    }
    expect(errados).toEqual([]);
  });

  it('rp.id ausente: usa o hostname da aba (e a proposta traz esse host)', async () => {
    const { deps, store, create } = montar('https://bank.com/x');
    const passkey = await decideCreate(entrada({ rpId: undefined }), deps);
    expect(passkey).not.toBeNull();
    expect(create.mock.calls[0][0].rpId).toBe('bank.com');
    expect((store.mock.calls[0][0] as { site: string }).site).toBe('bank.com');
  });

  it('user.name ausente: username vazio, aceito', async () => {
    const { deps, store } = montar('https://bank.com/x');
    const passkey = await decideCreate(entrada({ userName: undefined }), deps);
    expect(passkey).not.toBeNull();
    expect((store.mock.calls[0][0] as { username: string }).username).toBe('');
  });
});

describe('decideCreate: o background não confirmou', () => {
  it('stored false: null', async () => {
    const { deps, store } = montar('https://bank.com/x', async () => false);
    expect(await decideCreate(entrada(), deps)).toBeNull();
    expect(store).toHaveBeenCalledTimes(1);
  });

  it('requestStore que rejeita: null, sem lançar', async () => {
    const { deps } = montar('https://bank.com/x', async () => {
      throw new Error('bridge morreu');
    });
    expect(await decideCreate(entrada(), deps)).toBeNull();
  });
});

describe('decideCreate: o filtro recusa, nem pergunta', () => {
  it('rp.id e aba que o filtro do #1059 recusa: null e requestStore não é chamado', async () => {
    const casos: Array<[string, Partial<CreateInput>, string]> = [
      ['https://bank.com/x', { rpId: 'BANK.com' }, 'rp.id em maiúsculas'],
      ['https://bank.com/x', { rpId: 'evil.com' }, 'rp.id de outro site'],
      ['https://bank.com/x', { rpId: 'com' }, 'rp.id é um TLD'],
      ['https://xbank.com/x', { rpId: 'bank.com' }, 'sufixo sem ponto (xbank.com)'],
      ['https://bank.com/x', { rpId: 'bank.com:443' }, 'rp.id com porta'],
      ['http://bank.com/x', { rpId: 'bank.com' }, 'http fora de localhost'],
      ['http://127.0.0.1/x', { rpId: '127.0.0.1' }, 'http com IP'],
      ['http://[::1]/x', { rpId: '[::1]' }, 'http com IPv6'],
      ['http://foo.localhost/x', { rpId: 'foo.localhost' }, 'http em subdomínio de localhost'],
      ['https://bank.com/x', { userName: 'a\uD800' }, 'user.name com surrogate isolado'],
      ['https://bank.com/x', { userName: 123 }, 'user.name que não é string'],
    ];
    const errados: string[] = [];
    for (const [href, over, nome] of casos) {
      const { deps, store } = montar(href);
      const passkey = await decideCreate(entrada(over), deps);
      if (passkey !== null || store.mock.calls.length !== 0) errados.push(nome);
    }
    expect(errados).toEqual([]);
  });

  it('premissa do filtro: a proposta que o MAIN pergunta passa no do background na aba certa e não em outra aba', async () => {
    const { deps, store } = montar('https://bank.com/x', async () => true);
    await decideCreate(entrada(), deps);
    const valida = store.mock.calls[0][0] as Record<string, unknown>;
    // Premissa: a proposta legítima passa; a mesma com o rp.id trocado não.
    expect(acceptContentProposal(valida, 'https://bank.com/x')).not.toBeNull();
    expect(acceptContentProposal(valida, 'https://evil.com/x')).toBeNull();
    expect(acceptContentProposal(valida, 'http://bank.com/x')).toBeNull();
  });
});
