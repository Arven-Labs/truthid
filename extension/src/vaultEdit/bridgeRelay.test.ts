import { describe, expect, it, vi } from 'vitest';
import { relayVaultEdit, VAULT_EDIT_CHANNEL } from './bridgeRelay';

// P128 b (Sessão 297): o bridge (isolated world) repassa a proposta ao background
// e devolve ao MAIN world um `stored` que só vale `true` se o background disse
// `{ stored: true }`. A resposta carrega SÓ isso (a proposta leva a chave privada
// e não pode voltar ao `window`).

const PROPOSTA = {
  site: 'bank.com',
  url: 'https://bank.com',
  username: 'ana',
  password: '',
  notes: '',
  passkey: { rp_id: 'bank.com', private_key_hex: 'SENT-priv' },
};

function pedido(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { channel: VAULT_EDIT_CHANNEL, direction: 'request', requestId: 'r1', ...PROPOSTA, ...over };
}

function deps(send: (p: Record<string, unknown>) => Promise<unknown>) {
  return { send: vi.fn(send), post: vi.fn() };
}

describe('relayVaultEdit', () => {
  it('pedido com requestId e background { stored: true }: repassa a proposta sem os campos do protocolo e responde stored true', async () => {
    const d = deps(async () => ({ stored: true }));
    await relayVaultEdit(pedido(), d);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send.mock.calls[0][0]).toStrictEqual(PROPOSTA);
    expect(d.post).toHaveBeenCalledTimes(1);
    // Objeto inteiro: nada da proposta (nem a chave privada) volta ao `window`.
    expect(d.post.mock.calls[0][0]).toStrictEqual({
      channel: VAULT_EDIT_CHANNEL,
      direction: 'response',
      requestId: 'r1',
      stored: true,
    });
  });

  it('a resposta é ignorada (o bridge não relê o que ele mesmo postou)', async () => {
    const d = deps(async () => ({ stored: true }));
    await relayVaultEdit(pedido({ direction: 'response', stored: true }), d);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.post).not.toHaveBeenCalled();
  });

  it('outro canal, ou dado que não é objeto: ignorado', async () => {
    const d = deps(async () => ({ stored: true }));
    await relayVaultEdit(pedido({ channel: '__outro__' }), d);
    await relayVaultEdit(null, d);
    await relayVaultEdit('texto', d);
    await relayVaultEdit(undefined, d);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.post).not.toHaveBeenCalled();
  });

  it('background que não confirma estritamente { stored: true } vira stored false', async () => {
    const respostas: unknown[] = [undefined, null, {}, { stored: false }, { stored: 'yes' }, { stored: 1 }, { stored: 'true' }, true];
    const errados: string[] = [];
    for (const resposta of respostas) {
      const d = deps(async () => resposta);
      await relayVaultEdit(pedido(), d);
      const postado = d.post.mock.calls[0]?.[0] as { stored?: unknown } | undefined;
      if (postado?.stored !== false) errados.push(JSON.stringify(resposta) + ' -> ' + JSON.stringify(postado));
    }
    expect(errados).toEqual([]);
  });

  it('send que rejeita ou lança de forma síncrona (extensão recarregada): responde stored false na hora', async () => {
    const rejeita = deps(async () => {
      throw new Error('Extension context invalidated');
    });
    await relayVaultEdit(pedido(), rejeita);
    expect(rejeita.post.mock.calls[0]?.[0]).toStrictEqual({
      channel: VAULT_EDIT_CHANNEL,
      direction: 'response',
      requestId: 'r1',
      stored: false,
    });

    const lanca = {
      send: vi.fn((): Promise<unknown> => {
        throw new Error('Extension context invalidated');
      }),
      post: vi.fn(),
    };
    await relayVaultEdit(pedido(), lanca);
    expect(lanca.post).toHaveBeenCalledTimes(1);
    expect(lanca.post.mock.calls[0]?.[0]).toStrictEqual({
      channel: VAULT_EDIT_CHANNEL,
      direction: 'response',
      requestId: 'r1',
      stored: false,
    });
  });

  it('o requestId da resposta é o do pedido', async () => {
    const d = deps(async () => ({ stored: true }));
    await relayVaultEdit(pedido({ requestId: 'outro-id' }), d);
    expect((d.post.mock.calls[0]?.[0] as { requestId?: string }).requestId).toBe('outro-id');
  });

  it('sem requestId: só repassa (compatível com mensagem antiga), não posta nada', async () => {
    const d = deps(async () => ({ stored: true }));
    const { requestId: _omitido, ...semId } = pedido();
    await relayVaultEdit(semId, d);
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.post).not.toHaveBeenCalled();
  });
});
