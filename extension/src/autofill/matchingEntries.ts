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

// P133 (Sessão 302): o host vem do `sender.url`, que o navegador fixa (o content script
// não o forja), e não do `hostname` do corpo da mensagem, que é da página: um renderer
// comprometido o troca por `com` ou pelo host de outro site. Ao contrário do `tabContext`
// do login com passkey (`webauthnRequest.ts`), aceita `http:` e `https:`: o content script
// do autofill declara `http://*/*` e `https://*/*` (`autofill.content.ts`). Sem `sender.url`
// válido, devolve vazio.
//
// Limites conhecidos: (1) `matchesOrigin` ainda casa por sufixo sem lista de sufixos
// públicos: uma página em `evil.github.io` recebe a entrada `github.io` (S4 do auditor da
// Sessão 301, anterior a este PR). (2) Host com ponto final (`bank.com.`) não casa, como o
// `location.hostname` já não casava. (3) Content script em iframe não existe hoje (sem
// `allFrames`); se passar a existir, o `sender.url` é o do frame, e a decisão de qual host
// vale é de quem o habilitar. (4) A fiação do handler só é provada por um teste que lê o
// texto de `background.ts`, não por execução; nada rodou no navegador.
export function handleGetMatchingEntries(
  sender: AutofillSender | undefined,
  entries: VaultEntry[],
): AutofillEntry[] {
  const host = hostOfSender(sender);
  return host === null ? [] : entriesForAutofill(entries, host);
}

function hostOfSender(sender: AutofillSender | undefined): string | null {
  if (sender?.url === undefined) return null;
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') return null;
  return url.hostname;
}
