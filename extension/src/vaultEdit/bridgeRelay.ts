// Bridge (isolated world) → background → MAIN world, para o `create()` de passkey
// (P128 b, Sessão 297). O MAIN world não tem `chrome.*` e não enxerga a fila: só o
// background sabe se a proposta ficou gravada. O MAIN posta um pedido com
// `requestId`, o bridge repassa ao background e devolve `{ stored }`; o MAIN só
// entrega a passkey ao site com `stored: true` (ver `storeRequest.ts`).
//
// A resposta leva SÓ `stored`: a proposta carrega a chave privada e não pode voltar
// ao `window`. O bridge ignora `direction: 'response'` (senão relê a própria
// resposta, que passa pelo mesmo canal, como se fosse uma proposta).
//
// Módulo puro (sem `chrome`, sem `window`): o `send` e o `post` entram por `deps`.
export const VAULT_EDIT_CHANNEL = '__truthid_vault_edit__';

export interface RelayDeps {
  send: (proposal: Record<string, unknown>) => Promise<unknown>;
  post: (response: Record<string, unknown>) => void;
}

function isStored(response: unknown): boolean {
  return typeof response === 'object' && response !== null && (response as { stored?: unknown }).stored === true;
}

export async function relayVaultEdit(data: unknown, deps: RelayDeps): Promise<void> {
  if (typeof data !== 'object' || data === null) return;
  const { channel, direction, requestId, ...proposal } = data as Record<string, unknown>;
  if (channel !== VAULT_EDIT_CHANNEL || direction === 'response') return;

  // `async () => ...` transforma uma exceção síncrona do `send` (extensão
  // recarregada: "Extension context invalidated") em rejeição, tratada abaixo.
  const stored = await (async () => deps.send(proposal))().then(isStored, () => false);
  if (typeof requestId !== 'string') return;
  try {
    deps.post({ ...proposal, channel: VAULT_EDIT_CHANNEL, direction: 'response', requestId, stored });
  } catch {
    // Sem janela para responder: o MAIN cai no prazo e usa o `create` nativo.
  }
}
