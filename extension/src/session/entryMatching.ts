import { parse } from 'tldts';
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
 *    `com.`), o caso que a regra 1 fecha. P159 (Sessão 338): `X` também não pode ser
 *    sufixo público (`www.github.io` não casa a página `github.io`, nem `www.co.uk` a
 *    `co.uk`); `www.X` com `X` registrável (`www.bank.com`, `www.mysite.github.io`)
 *    continua casando a página `X`.
 *
 * P133 (Sessão 337): a regra 1 não vale quando o host da entrada É um sufixo público (lista
 * ICANN e seção privada da Public Suffix List, `tldts` com `allowPrivateDomains`): `github.io`
 * e `co.uk` são o sufixo de páginas de donos diferentes, então `evil.github.io` não recebe a
 * entrada `github.io`, nem `bbc.co.uk` a `co.uk`. Vale também com ponto final (`github.io.`). A
 * igualdade (`github.io` × `github.io`) e o domínio registrável abaixo do sufixo privado
 * (`mysite.github.io` × `www.mysite.github.io`) continuam casando.
 *
 * Esta função compara só o HOST: o esquema e a porta da entrada são comparados por
 * `matchesPageOrigin` (P133 (b)(2)). O IP (`192.168.1.1`) não é sufixo público e segue como
 * antes (a regra 1 só olha rótulos), como o texto que o `tldts` não reconhece.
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

/** Porta efetiva de uma URL http(s): a escrita, ou a padrão do esquema (80, 443). */
export function effectivePort(url: URL): string {
  if (url.port !== '') return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

interface DeclaredOrigin {
  protocol: 'http:' | 'https:';
  port: string;
}

/** Esquema e porta efetiva que um texto (`entry.url` ou `entry.site`) declara; `null` se não é uma URL http(s). */
function declaredOrigin(value: string): DeclaredOrigin | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return { protocol: url.protocol === 'https:' ? 'https:' : 'http:', port: effectivePort(url) };
}

/**
 * Mesmo esquema e porta efetiva, ou o upgrade `http://X` (porta 80) para `https://X` (porta
 * 443). O contrário, `https` em página `http`, não: a senha iria em claro.
 */
function originAllows(origin: DeclaredOrigin, page: PageOrigin): boolean {
  if (origin.protocol === page.protocol && origin.port === page.port) return true;
  return (
    origin.protocol === 'http:' &&
    page.protocol === 'https:' &&
    origin.port === '80' &&
    page.port === '443'
  );
}

/**
 * P133 (b)(2), Sessão 307 (decisões do dono, 2026-12-21): além do host (`matchesOrigin`), a
 * entrada cuja `url` ou `site` é uma URL http(s) só aparece com o esquema e a porta dela:
 * `https://X` só em https; `http://X` em http e na versão https com as portas padrão
 * (upgrade); a porta EFETIVA tem de ser igual (80 e 443 são as padrão). Um texto que não é
 * URL http(s) é ignorado (é o que impede `site: bank.com` de liberar a página http de uma
 * `url: https://bank.com`), e TODAS as URLs http(s) que sobram (`url` e `site`) têm de passar:
 * a decisão é a INTERSEÇÃO, não a mais restrita, e ela pode ficar vazia (`url`
 * `https://bank.com:8443` com `site` `https://bank.com`: nenhuma página casa).
 *
 * Limites, fixados por teste de caracterização (não aprovados): (1) entrada SEM URL http(s)
 * (`site: bank.com` com `url` vazia ou `bank.com`, `ftp://…`, `wss://…`, `bank.com:8443`, que
 * o `new URL` lê como esquema `bank.com:`) não traz o que comparar e só olha o host, em
 * qualquer esquema e porta; só as capturadas (`url: location.origin`) e as com URL completa
 * ganham a proteção. (2) A origem não fica ligada ao host que casou: a `url` de OUTRO host
 * (`https://sso.idp.com:8443`) também restringe a página do `site`. (3) `site: localhost:3000`
 * sem esquema tem host vazio e não casa nunca (já era assim). Não medi o que o Chrome e o
 * Firefox entregam em `sender.url` num redirecionamento.
 */
export function matchesPageOrigin(
  entry: Pick<VaultEntry, 'site' | 'url'>,
  page: PageOrigin,
): boolean {
  if (!matchesOrigin(entry, page.hostname)) return false;
  return [entry.url, entry.site]
    .map(declaredOrigin)
    .every((origin) => origin === null || originAllows(origin, page));
}

/** Dois rótulos não vazios ou mais: `bank.com` e `bank.com.` sim; `com`, `com.` e `.com` não. */
function hasTwoLabels(host: string): boolean {
  return host.split('.').filter((label) => label !== '').length >= 2;
}

/**
 * P133 (Sessão 337) e P159 (Sessão 338): o host é um sufixo público (lista ICANN ou seção
 * privada: `com`, `co.uk`, `github.io`, `herokuapp.com`, `s3.amazonaws.com`)? O `tldts` devolve
 * `publicSuffix` preenchido e `domain` (o domínio registrável) nulo nesses casos; para um domínio
 * registrável (`bank.com`, `mysite.github.io`) o `domain` vem preenchido, e para IP o
 * `publicSuffix` é nulo (`false`, segue como antes). As duas regras de `candidateMatches` (1 e
 * 2) chamam esta função depois do seu `hasTwoLabels`: host de um rótulo só (`localhost`) já é
 * barrado por `hasTwoLabels` (nem chega aqui), e a forma com ponto inicial (`.github.io`) sai
 * daqui como `true` e é barrada pelo `!isPublicSuffix` de cada regra.
 */
function isPublicSuffix(host: string): boolean {
  const parsed = parse(host, { allowPrivateDomains: true });
  return parsed.publicSuffix !== null && parsed.domain === null;
}

function candidateMatches(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  // Regra 1: entrada de um rótulo só (com ou sem ponto final) só casa por igualdade. P133
  // (Sessão 337): o sufixo público também só casa por igualdade.
  if (hasTwoLabels(candidate) && !isPublicSuffix(candidate) && target.endsWith(`.${candidate}`)) {
    return true;
  }
  // Regra 2: `www.X` da entrada vale na página `X`, exata. P159 (Sessão 338): `X` não pode
  // ser sufixo público (`www.github.io` não casa `github.io`).
  if (candidate.startsWith('www.')) {
    const bare = candidate.slice(4);
    return hasTwoLabels(bare) && !isPublicSuffix(candidate) && bare === target;
  }
  return false;
}
