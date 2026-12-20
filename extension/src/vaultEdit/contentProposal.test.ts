import { describe, expect, it, vi } from 'vitest';
import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import { handleEnqueueMessage, type ContentProposal } from './contentProposal';

// Medição da etapa 0 do P121 (Sessão 294): prova que, ANTES da correção, o
// que a página manda pelo canal `__truthid_vault_edit__` chega à fila sem
// nenhuma checagem. Sai no commit da correção.
describe('handleEnqueueMessage, comportamento anterior à correção', () => {
  it('uma proposta forjada pela página chega à fila como foi escrita', () => {
    const forged: ContentProposal = {
      site: 'banco.com',
      url: 'https://banco.com',
      username: 'vitima',
      password: 'senha-do-atacante',
      notes: '',
      targetEntryId: 'e1',
    };
    const add = vi.fn(async () => undefined);

    handleEnqueueMessage(
      { type: VAULT_EDIT_ENQUEUE_MESSAGE, proposal: forged },
      { url: 'https://example.com/login' },
      add,
    );

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(forged);
  });
});
