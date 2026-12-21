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
 * "example.com" bate em "www.example.com"; com as exceções das regras 1 e 2
 * abaixo) — cobre o caso comum de o usuário ter cadastrado só o domínio-base.
 *
 * P133 (b), Sessão 303: o sentido inverso (entrada "login.example.com" bate
 * na página "example.com") saiu. Com ele, uma página cujo host é um SUFIXO
 * (`com`, `co.uk`, o apex `github.io`) casava as entradas de tudo abaixo
 * dele. Custo: quem tem só a entrada de um subdomínio perde o autofill no
 * domínio-base; além disso, o `newCredentialCapture` (`hasExistingMatch`)
 * decide "já existe?" por este casamento, então ali volta a aparecer a
 * proposta de salvar (uma entrada nova, que pode duplicar a do subdomínio).
 * Uma entrada com ponto inicial (`.bank.com`) deixa de casar. O caso mais
 * comum, a captura em `www.bank.com` (`site = location.hostname`), voltou a
 * casar `bank.com` na regra 2 abaixo; os outros subdomínios (`login.bank.com`)
 * continuam com o custo.
 *
 * P133 (b)(1), Sessão 305 (decisões do dono, 2026-12-20), duas regras:
 * 1. Uma entrada de UM RÓTULO SÓ (`com`, `br`, `localhost`, também com ponto final:
 *    `com.`) é um sufixo ou um nome sem dono: só a igualdade vale; ela não casa mais
 *    as páginas abaixo dela (`app.localhost` deixa de casar a entrada `localhost`).
 *    Conta rótulos NÃO vazios (`hasTwoLabels`), não "tem ponto": `com.` tem ponto e
 *    um rótulo só.
 * 2. A entrada `www.X` também casa a página `X`, e só ela (não `m.X` nem `login.X`):
 *    desfaz o custo acima para a captura em `www.bank.com`. `X` precisa ter dois
 *    rótulos, senão a entrada `www.com` casaria a página `com` (e `www.com.`, a página
 *    `com.`), o caso que a regra 1 fecha.
 *
 * Limite que continua aberto (sem a Public Suffix List, decisão do dono): a regra 1 só
 * olha se a entrada tem dois rótulos, então `evil.github.io` ainda recebe a entrada
 * `github.io`, e uma entrada `co.uk` ainda casa `bbc.co.uk`. O esquema e a porta da
 * entrada não entram na comparação.
 */
export function matchesOrigin(entry: Pick<VaultEntry, 'site' | 'url'>, hostname: string): boolean {
  const target = hostname.toLowerCase();
  const candidates = [extractHostname(entry.url), extractHostname(entry.site)].filter(
    (h): h is string => h !== null && h.length > 0,
  );

  return candidates.some((candidate) => candidateMatches(candidate, target));
}

/**
 * P133 (b)(2): a página que pede o autofill, como o `sender.url` a descreve. `port` é a porta
 * EFETIVA (a padrão do esquema quando a URL não traz uma).
 */
export interface PageOrigin {
  hostname: string;
  protocol: 'http:' | 'https:';
  port: string;
}

/** P133 (b)(2): esqueleto, só o hostname (a regra de esquema e porta vem na implementação). */
export function matchesPageOrigin(
  entry: Pick<VaultEntry, 'site' | 'url'>,
  page: PageOrigin,
): boolean {
  return matchesOrigin(entry, page.hostname);
}

/** Dois rótulos não vazios ou mais: `bank.com` e `bank.com.` sim; `com`, `com.` e `.com` não. */
function hasTwoLabels(host: string): boolean {
  return host.split('.').filter((label) => label !== '').length >= 2;
}

function candidateMatches(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  // Regra 1: entrada de um rótulo só (com ou sem ponto final) só casa por igualdade.
  if (hasTwoLabels(candidate) && target.endsWith(`.${candidate}`)) return true;
  // Regra 2: `www.X` da entrada vale na página `X`, exata.
  if (candidate.startsWith('www.')) {
    const bare = candidate.slice(4);
    return hasTwoLabels(bare) && bare === target;
  }
  return false;
}
