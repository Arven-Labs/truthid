// ESQUELETO (P128 b, Sessão 297): comportamento ANTIGO do bridge (repassa
// sem responder, sem filtrar `direction`), para a rodada vermelha cair por
// asserção. A implementação troca o corpo e remove este aviso.
export const VAULT_EDIT_CHANNEL = '__truthid_vault_edit__';

export interface RelayDeps {
  send: (proposal: Record<string, unknown>) => Promise<unknown>;
  post: (response: Record<string, unknown>) => void;
}

export async function relayVaultEdit(data: unknown, deps: RelayDeps): Promise<void> {
  if (typeof data !== 'object' || data === null) return;
  const { channel, ...proposal } = data as Record<string, unknown>;
  if (channel !== VAULT_EDIT_CHANNEL) return;
  void deps.send(proposal).catch(() => {});
}
