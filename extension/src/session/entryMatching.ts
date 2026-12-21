import type { VaultEntry } from './sessionState';

/**
 * `entry.site` costuma ser só o domínio (ex: "github.com"), mas às vezes é
 * digitado com protocolo/path por engano — tenta como URL primeiro (mesmo
 * parser usado pra `entry.url`) e cai pro texto cru se não for uma URL
 * válida.
 */
function extractHostname(value: string): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

/**
 * Uma entrada "bate" com o hostname da página atual se o hostname de
 * `entry.url` (preferencial, mais confiável) ou de `entry.site` (fallback)
 * for igual, ou se a página for subdomínio da entrada (entrada para
 * "example.com" bate em "www.example.com") — cobre o caso comum de o
 * usuário ter cadastrado só o domínio-base.
 *
 * P133 (b), Sessão 303: o sentido inverso (entrada "www.example.com" bate
 * na página "example.com") saiu. Com ele, uma página cujo host é um SUFIXO
 * (`com`, `co.uk`, o apex `github.io`) casava as entradas de tudo abaixo
 * dele. Custo: quem tem só a entrada do subdomínio perde o autofill no
 * domínio-base, e isso inclui as entradas capturadas sozinhas, que gravam
 * `site = location.hostname` (`www.bank.com`); além disso, o
 * `newCredentialCapture` (`hasExistingMatch`) decide "já existe?" por este
 * casamento, então no domínio-base volta a aparecer a proposta de salvar
 * (uma entrada nova, que pode duplicar a do subdomínio). Uma entrada com
 * ponto inicial (`.bank.com`) deixa de casar. Não resolve `evil.github.io` recebendo a entrada
 * `github.io` (precisaria da Public Suffix List), nem o esquema e a porta
 * da entrada, que não entram na comparação.
 */
export function matchesOrigin(entry: Pick<VaultEntry, 'site' | 'url'>, hostname: string): boolean {
  const target = hostname.toLowerCase();
  const candidates = [extractHostname(entry.url), extractHostname(entry.site)].filter(
    (h): h is string => h !== null && h.length > 0,
  );

  const siteHost = extractHostname(entry.site);
  return candidates.some(
    (candidate) =>
      candidate === target || target.endsWith(`.${candidate}`) || (siteHost !== null && siteHost.endsWith(`.${target}`)),
  );
}
