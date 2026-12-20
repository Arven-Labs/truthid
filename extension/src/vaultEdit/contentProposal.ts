import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import type { VaultEditProposal } from './pendingEdits';

// Proposta de credencial vinda de um content script (página real). O corpo
// da mensagem é controlado pela página: o `background` é o único contexto que
// recebe o `sender` autêntico do navegador.
//
// ⚠️ Só o `background` importa este módulo (ele chama `addPendingEdit`, que usa
// `chrome.storage.session`; ver o aviso em `pendingEdits.ts`).
export type ContentProposal = Omit<VaultEditProposal, 'id' | 'createdAtMs'>;

export interface EnqueueMessage {
  type?: string;
  proposal?: ContentProposal;
}

export function handleEnqueueMessage(
  message: EnqueueMessage | undefined,
  _sender: { url?: string } | undefined,
  add: (proposal: ContentProposal) => Promise<unknown>,
): void {
  if (message?.type !== VAULT_EDIT_ENQUEUE_MESSAGE || !message.proposal) return;
  void add(message.proposal);
}
