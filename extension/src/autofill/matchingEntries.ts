import { effectivePort, matchesPageOrigin, type PageOrigin } from '../session/entryMatching';
import type { SessionState, VaultEntry } from '../session/sessionState';
import { respondOnce } from '../util/respondOnce';

/**
 * Entrada como o content script a recebe na LISTA: só os campos que o menu mostra (P130,
 * P133 b). Sem senha (P149): a página a pede no clique, pelo `id`.
 */
export type AutofillEntry = Pick<VaultEntry, 'id' | 'site' | 'url' | 'username'>;

// P130 (Sessão 301) e P133 (b)(3) (Sessão 304): a resposta de GET_MATCHING_ENTRIES vai ao
// content script, que roda dentro da página. A chave privada da passkey, as notas e os
// perfis ficam no background: a lista só leva site, url e username (overlay.ts,
// newCredentialCapture.ts), a senha vai no clique (P149) e o login com passkey tem canal
// próprio (webauthnRequest.ts).
// A resposta é uma LISTA DE INCLUSÃO (quatro campos copiados um a um), não "a entrada menos
// `passkey`": um campo que o Mobile passe a mandar (hoje `favorite`, `type`, `created_at`,
// `updated_at`, `vault_repository.dart:362-399`) não chega à página sem alguém o incluir.
//
// Limites conhecidos: (1) o pedido pelo `hostname` do corpo foi fechado no P133
// (`handleGetMatchingEntries`, abaixo); o que sobra do casamento por sufixo está nos
// limites daquela função. (2) A fiação em `background.ts` é exercitada por
// `backgroundListeners.test.ts` (importa o background com stub de `chrome`); não é
// prova no navegador real.
export function entriesForAutofill(entries: VaultEntry[], page: PageOrigin): AutofillEntry[] {
  return entries
    .filter((entry) => matchesPageOrigin(entry, page))
    .map(({ id, site, url, username }) => ({ id, site, url, username }));
}

/** O que o background lê do `sender` do navegador (o `url` é o do frame que enviou). */
export interface AutofillSender {
  url?: string;
}

// P133 (Sessão 302): o host vem do `sender.url`, que o navegador fixa a partir do frame
// (o JavaScript do content script não o escolhe), e não do `hostname` do corpo da
// mensagem, que é da página: um renderer comprometido o trocaria por `com` ou pelo host de
// outro site. Como o `tabContext` do login com passkey (`webauthnRequest.ts`), aceita
// `http:` e `https:`, mas sem a regra de contexto seguro que o `tabContext` aplica depois
// (`isSecureContextUrl`): o content script do autofill declara `http://*/*` e
// `https://*/*` (`autofill.content.ts`). Sem `sender.url` válido, devolve vazio.
//
// Limites conhecidos (decisão do dono, 2026-12-20: o resto fica no P133 do PENDING):
// O sentido inverso, que deixava uma página cujo host É o sufixo (`com`, `co.uk`, o apex
// `github.io`) receber as entradas de tudo abaixo dele, saiu no P133 (b) (Sessão 303). Custo:
// quem tem só a entrada de um subdomínio (`login.bank.com`) perde
// o autofill no domínio-base, e a captura volta a propor salvar ali (`hasExistingMatch`
// recebe lista vazia; pode duplicar a entrada). A entrada `www.bank.com` voltou a casar
// `bank.com` no P133 (b)(1) (Sessão 305), e uma entrada de um rótulo só (`com`) só casa por
// igualdade. O sufixo público (`github.io`, `co.uk`, `herokuapp.com`) saiu no sentido direto
// na Sessão 337 (`matchesOrigin` consulta a Public Suffix List via `tldts`): a entrada do
// sufixo só casa por igualdade, e a regra 2 (`www.X` ↔ `X`) também consulta a PSL desde o P159
// (Sessão 338): `www.github.io` não casa a página `github.io`, `www.bank.com` continua casando
// `bank.com`. O esquema e a porta do `sender.url` entram na comparação
// (P133 (b)(2), Sessão 307, `matchesPageOrigin`):
// uma entrada `https://bank.com` não é mais oferecida em `http://bank.com` nem em
// `https://bank.com:8443`; a entrada sem esquema http(s) na `url`/`site` só olha o host (limite).
// (1) Host com ponto final (`bank.com.`) não casa,
// como o `location.hostname` já não casava. (2) Content script em iframe não existe hoje
// (sem `allFrames`, lido); com site isolation um renderer comprometido só alcança frames
// do próprio processo, sem ele (Firefox para Android sem Fission) a premissa "só no
// topo" vale para o script honesto, não para o processo. (3) A fiação do handler é
// exercitada por `backgroundListeners.test.ts`; nada rodou no navegador.
export function handleGetMatchingEntries(
  sender: AutofillSender | undefined,
  entries: VaultEntry[],
): AutofillEntry[] {
  const page = pageOfSender(sender);
  return page === null ? [] : entriesForAutofill(entries, page);
}

export type AutofillCredential = Pick<VaultEntry, 'username' | 'password'>;

// P149: a senha de UMA entrada, pedida no clique. O `id` vem da página, então só vale se a
// entrada também casar a origem do `sender.url`, como na lista.
export function handleGetAutofillCredential(
  sender: AutofillSender | undefined,
  message: { id?: unknown } | undefined,
  entries: VaultEntry[],
): AutofillCredential | null {
  const page = pageOfSender(sender);
  const id = message?.id;
  if (page === null || typeof id !== 'string' || id === '') return null;
  const entry = entries.find((e) => e.id === id && matchesPageOrigin(e, page));
  return entry ? { username: entry.username, password: entry.password } : null;
}

export interface MatchingEntriesResponse {
  entries: AutofillEntry[];
}

/** P157: resposta do canal GET_MATCHING_ENTRIES; falha de leitura responde lista vazia. */
export function respondMatchingEntries(
  loadActiveSession: () => Promise<SessionState | null>,
  sender: AutofillSender | undefined,
  sendResponse: (response: MatchingEntriesResponse) => void,
): true {
  return respondOnce<MatchingEntriesResponse>(
    async () => {
      const session = await loadActiveSession();
      return { entries: handleGetMatchingEntries(sender, session?.entries ?? []) };
    },
    { entries: [] },
    sendResponse,
  );
}

export interface AutofillCredentialResponse {
  credential: AutofillCredential | null;
}

/** P157: resposta do canal GET_AUTOFILL_CREDENTIAL; falha de leitura responde null. */
export function respondAutofillCredential(
  loadActiveSession: () => Promise<SessionState | null>,
  sender: AutofillSender | undefined,
  message: { id?: unknown } | undefined,
  sendResponse: (response: AutofillCredentialResponse) => void,
): true {
  return respondOnce<AutofillCredentialResponse>(
    async () => {
      const session = await loadActiveSession();
      return { credential: handleGetAutofillCredential(sender, message, session?.entries ?? []) };
    },
    { credential: null },
    sendResponse,
  );
}

function pageOfSender(sender: AutofillSender | undefined): PageOrigin | null {
  if (sender?.url === undefined) return null;
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname === '') return null;
  return {
    hostname: url.hostname,
    protocol: url.protocol === 'https:' ? 'https:' : 'http:',
    port: effectivePort(url),
  };
}
