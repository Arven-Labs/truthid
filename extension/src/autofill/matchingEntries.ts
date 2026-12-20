import { matchesOrigin } from '../session/entryMatching';
import type { VaultEntry } from '../session/sessionState';

/** Entrada como o content script a recebe: sem `passkey` (P130). */
export type AutofillEntry = Omit<VaultEntry, 'passkey'>;

// P130 (Sessão 301): a resposta de GET_MATCHING_ENTRIES vai ao content script, que
// roda dentro da página. A chave privada da passkey (e o id da credencial) ficam no
// background: o autofill só lê site, url, username e password (overlay.ts,
// newCredentialCapture.ts), e o login com passkey tem canal próprio (webauthnRequest.ts).
//
// Limites conhecidos: (1) o `hostname` ainda vem do corpo da mensagem, não do
// `sender`, então um renderer comprometido pede o hostname de outro site e recebe as
// senhas dele (decisão do dono, 2026-12-20: fora deste PR). (2) `notes` e `profiles`
// seguem na resposta, embora nenhum consumidor os leia. (3) A fiação (o handler
// chama esta função) não tem teste: `background.ts` não é importável nos testes.
export function entriesForAutofill(entries: VaultEntry[], hostname: string): AutofillEntry[] {
  return entries
    .filter((entry) => matchesOrigin(entry, hostname))
    .map(({ passkey: _passkey, ...rest }) => rest);
}
