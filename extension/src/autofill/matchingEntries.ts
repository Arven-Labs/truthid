import { matchesOrigin } from '../session/entryMatching';
import type { VaultEntry } from '../session/sessionState';

/** Entrada como o content script a recebe: sem `passkey` (P130). */
export type AutofillEntry = Omit<VaultEntry, 'passkey'>;

// P130 (Sessão 301): a resposta de GET_MATCHING_ENTRIES vai ao content script, que
// roda dentro da página. A chave privada da passkey (e o id da credencial) ficam no
// background: o autofill só lê site, url, username e password (overlay.ts,
// newCredentialCapture.ts), e o login com passkey tem canal próprio (webauthnRequest.ts).
//
// Limites conhecidos (decisão do dono, 2026-12-20: fora deste PR): (1) o `hostname`
// ainda vem do corpo da mensagem, não do `sender`, e `matchesOrigin` casa por sufixo
// nos dois sentidos, sem lista de sufixos públicos: um renderer comprometido que pede
// `com`, `com.br` ou o host de outro site recebe usuário, senha e notas de todas as
// entradas que casam (a sonda do auditor, sobre uma cópia da função, casou `com` com
// `bank.com` e `mail.google.com`). (2) A resposta é a entrada MENOS `passkey`, não uma
// lista de campos: em tempo de execução ela também leva `notes`, `profiles`, `id` e o
// que o Mobile manda (`favorite`, `type`, `created_at`, `updated_at`); o teste do
// conjunto exato de chaves prova o fixture do TypeScript, não esse payload. (3) A
// fiação em `background.ts` só é provada por um teste que lê o texto dela, não por
// execução.
export function entriesForAutofill(entries: VaultEntry[], hostname: string): AutofillEntry[] {
  return entries
    .filter((entry) => matchesOrigin(entry, hostname))
    .map(({ passkey: _passkey, ...rest }) => rest);
}

/** O que o background lê do `sender` do navegador (o `url` é o do frame que enviou). */
export interface AutofillSender {
  url?: string;
}

// P133 (Sessão 302): só o esqueleto, que ainda ignora o `sender` e devolve vazio.
export function handleGetMatchingEntries(
  _sender: AutofillSender | undefined,
  entries: VaultEntry[],
): AutofillEntry[] {
  return entriesForAutofill(entries, '');
}
