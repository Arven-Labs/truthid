import { describe, expect, it } from 'vitest';
import { matchesOrigin, matchesPageOrigin, type PageOrigin } from './entryMatching';

describe('matchesOrigin', () => {
  it('bate por hostname exato de entry.url', () => {
    expect(matchesOrigin({ site: '', url: 'https://github.com/login' }, 'github.com')).toBe(true);
  });

  it('bate por entry.site quando entry.url está vazio', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'github.com')).toBe(true);
  });

  it('bate quando a página atual é um subdomínio da entrada', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'www.github.com')).toBe(true);
  });

  // P133 (b), Sessão 303: o sentido inverso (a entrada é subdomínio da página) saiu. Ele
  // deixava uma página cujo host é um SUFIXO (`com`, `co.uk`, o apex `github.io`) casar as
  // entradas de tudo abaixo dele. O sentido "a página é subdomínio da entrada" continua.
  // P133 (b)(1), Sessão 305: `www.` é a exceção (regra 2); qualquer outro subdomínio da entrada
  // continua sem casar o domínio-base.
  it('NÃO bate quando a entrada é um subdomínio da página atual, exceto www. (premissa: o sentido oposto bate)', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'www.github.com')).toBe(true);
    expect(matchesOrigin({ site: 'login.github.com', url: '' }, 'github.com')).toBe(false);
    expect(matchesOrigin({ site: 'www.github.com', url: '' }, 'github.com')).toBe(true);
  });

  it('uma página cujo host é um sufixo (com, co.uk, github.io, localhost) não casa as entradas de baixo', () => {
    expect(matchesOrigin({ site: 'bank.com', url: '' }, 'bank.com')).toBe(true);
    const errados = [
      ['bank.com', 'com'],
      ['bbc.co.uk', 'co.uk'],
      ['me.github.io', 'github.io'],
      ['app.localhost', 'localhost'],
    ]
      .filter(([site, host]) => matchesOrigin({ site, url: '' }, host))
      .map(([site, host]) => `${site} x ${host}`);
    expect(errados).toEqual([]);
  });

  // O ponto é separador de rótulo, não "contém": `.bank.com` no MEIO do host não casa.
  it('o host da página só casa a entrada pelo FIM (x.bank.com.evil.com não casa bank.com)', () => {
    expect(matchesOrigin({ site: 'bank.com', url: '' }, 'sub.bank.com')).toBe(true);
    const errados = ['bank.com.evil.com', 'x.bank.com.evil.com', 'evil.com.bank.com.evil.net']
      .filter((host) => matchesOrigin({ site: 'bank.com', url: '' }, host));
    expect(errados).toEqual([]);
  });

  it('entry.url com subdomínio não casa a página do domínio-base', () => {
    expect(matchesOrigin({ site: '', url: 'https://login.bank.com/x' }, 'login.bank.com')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://login.bank.com/x' }, 'bank.com')).toBe(false);
  });

  it('localhost continua casando a entrada localhost', () => {
    expect(matchesOrigin({ site: 'localhost', url: '' }, 'localhost')).toBe(true);
  });

  it('não bate com domínio diferente', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'gitlab.com')).toBe(false);
  });

  it('não bate por sufixo textual sem separador de subdomínio (evita falso positivo)', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'notgithub.com')).toBe(false);
  });

  it('entry.url inválida não quebra — cai pro fallback de entry.site', () => {
    expect(matchesOrigin({ site: 'github.com', url: 'not a url' }, 'github.com')).toBe(true);
  });

  it('nem entry.site nem entry.url preenchidos — não bate com nada', () => {
    expect(matchesOrigin({ site: '', url: '' }, 'github.com')).toBe(false);
  });

  it('comparação não diferencia maiúsculas/minúsculas', () => {
    expect(matchesOrigin({ site: 'GitHub.com', url: '' }, 'github.com')).toBe(true);
  });

  // P133 (b)(1), Sessão 305, regra 1: uma entrada de um rótulo só (`com`, `br`) é um sufixo, não
  // um domínio de alguém: só a igualdade vale, nunca "a página é subdomínio dela".
  it('entrada de um rótulo só (com, br, localhost) não casa as páginas abaixo dela; a igualdade e a entrada a.b continuam', () => {
    expect(matchesOrigin({ site: 'com', url: '' }, 'com')).toBe(true);
    expect(matchesOrigin({ site: 'localhost', url: '' }, 'localhost')).toBe(true);
    expect(matchesOrigin({ site: 'a.b', url: '' }, 'x.a.b')).toBe(true);
    expect(matchesOrigin({ site: 'bank.com.', url: '' }, 'x.bank.com.')).toBe(true);
    expect(matchesOrigin({ site: 'com.', url: '' }, 'com.')).toBe(true);
    const errados = [
      ['com', 'bank.com'],
      ['br', 'banco.com.br'],
      ['localhost', 'app.localhost'],
      // O ponto final (FQDN) não faz de um rótulo só dois: `com.` continua sendo sufixo.
      ['com.', 'bank.com.'],
      ['com.', 'evil.com.'],
      ['localhost.', 'app.localhost.'],
      // Rótulo vazio (host que o DNS não resolve): `.com` e `com..` não viram dois rótulos.
      ['.com', 'x..com'],
      ['com..', 'x.com..'],
    ]
      .filter(([site, host]) => matchesOrigin({ site, url: '' }, host))
      .map(([site, host]) => `${site} x ${host}`);
    expect(errados).toEqual([]);
  });

  it('entrada de um rótulo só em entry.url também não casa as páginas abaixo dela', () => {
    expect(matchesOrigin({ site: '', url: 'http://com/' }, 'com')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'http://com/' }, 'bank.com')).toBe(false);
  });

  // P133 (Sessão 337): a regra 1 não vale quando o host da entrada É um sufixo público (lista
  // ICANN e seção privada, via `tldts`): `github.io` é o sufixo de milhares de páginas
  // independentes, não um domínio de alguém. A forma com ponto final também é o mesmo sufixo.
  it('entrada que É sufixo público não casa as páginas abaixo dela (ICANN, privado e ponto final)', () => {
    const errados = [
      ['github.io', 'evil.github.io'],
      ['github.io.', 'evil.github.io.'],
      ['GITHUB.IO', 'evil.github.io'],
      ['co.uk', 'bbc.co.uk'],
      ['com.br', 'banco.com.br'],
      ['herokuapp.com', 'app.herokuapp.com'],
      ['s3.amazonaws.com', 'mybucket.s3.amazonaws.com'],
      // IDN (Unicode e punycode), regra curinga (`*.ck`) e exceção (`!www.ck` é registrável).
      ['公司.cn', 'foo.公司.cn'],
      ['xn--55qx5d.cn', 'foo.xn--55qx5d.cn'],
      ['foo.ck', 'bar.foo.ck'],
    ]
      .filter(([site, host]) => matchesOrigin({ site, url: '' }, host))
      .map(([site, host]) => `${site} x ${host}`);
    expect(errados).toEqual([]);
  });

  it('a mesma regra vale quando o sufixo público vem em entry.url (github.io/ e co.uk/)', () => {
    // Controle positivo do mesmo formato: o host da URL é extraído e casa por igualdade.
    expect(matchesOrigin({ site: '', url: 'https://github.io/login' }, 'github.io')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://co.uk/login' }, 'co.uk')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://github.io/login' }, 'evil.github.io')).toBe(false);
    expect(matchesOrigin({ site: '', url: 'https://co.uk/login' }, 'bbc.co.uk')).toBe(false);
  });

  it('a igualdade e o domínio registrável abaixo de um sufixo privado continuam casando', () => {
    expect(matchesOrigin({ site: 'github.io', url: '' }, 'github.io')).toBe(true);
    expect(matchesOrigin({ site: 'co.uk', url: '' }, 'co.uk')).toBe(true);
    expect(matchesOrigin({ site: 'mysite.github.io', url: '' }, 'www.mysite.github.io')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://mysite.github.io/login' }, 'www.mysite.github.io')).toBe(true);
    expect(matchesOrigin({ site: 'app.herokuapp.com', url: '' }, 'www.app.herokuapp.com')).toBe(true);
    expect(matchesOrigin({ site: 'mybucket.s3.amazonaws.com', url: '' }, 'x.mybucket.s3.amazonaws.com')).toBe(true);
    expect(matchesOrigin({ site: 'bbc.co.uk', url: '' }, 'www.bbc.co.uk')).toBe(true);
    expect(matchesOrigin({ site: 'bank.com', url: '' }, 'login.bank.com')).toBe(true);
    // A exceção da PSL: `www.ck` é domínio registrável (não sufixo), então casa o subdomínio.
    expect(matchesOrigin({ site: 'www.ck', url: '' }, 'sub.www.ck')).toBe(true);
    // TLD desconhecido não vira sufixo público: o domínio registrável continua casando o subdomínio.
    expect(matchesOrigin({ site: 'bank.internal', url: '' }, 'login.bank.internal')).toBe(true);
  });

  // Caracterização (verde antes e depois): IP não é sufixo público no `tldts`
  // (`publicSuffix` nulo), então a regra 1 segue como era; o `!parsed.publicSuffix` da
  // guarda é o que mantém isto.
  it('IP não é sufixo público: a entrada IP continua casando por sufixo como antes (caracterização)', () => {
    expect(matchesOrigin({ site: '192.168.1.1', url: '' }, '192.168.1.1')).toBe(true);
    expect(matchesOrigin({ site: '192.168.1.1', url: '' }, 'x.192.168.1.1')).toBe(true);
  });

  // Regra 2: a captura grava `site = location.hostname` (`www.bank.com`); a mesma entrada
  // passa a valer na página `bank.com`, e só nela.
  it('a entrada www.bank.com também casa a página bank.com, em entry.site e em entry.url', () => {
    expect(matchesOrigin({ site: 'www.bank.com', url: '' }, 'www.bank.com')).toBe(true);
    expect(matchesOrigin({ site: 'www.bank.com', url: '' }, 'bank.com')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://www.bank.com/login' }, 'bank.com')).toBe(true);
    // A regra 1 continua valendo para a entrada `www.bank.com` (a ordem das regras não a esconde).
    expect(matchesOrigin({ site: 'www.bank.com', url: '' }, 'login.www.bank.com')).toBe(true);
  });

  // P159 (Sessão 338): a regra 2 também consulta a PSL: `www.<sufixo público>` não casa a
  // página do próprio sufixo (`github.io`, `co.uk`), que é o apex do provedor; `www.bank.com`
  // e `www.mysite.github.io` (bare registrável) continuam casando a página `X`.
  it('www.X com X sufixo público não casa a página X (ICANN, privado, ponto final, maiúsculas, IDN e curinga)', () => {
    const errados = [
      ['www.github.io', 'github.io'],
      ['www.herokuapp.com', 'herokuapp.com'],
      ['www.co.uk', 'co.uk'],
      ['www.com.br', 'com.br'],
      ['www.github.io.', 'github.io.'],
      ['www.GITHUB.IO', 'github.io'],
      ['www.公司.cn', '公司.cn'],
      ['www.xn--55qx5d.cn', 'xn--55qx5d.cn'],
      ['www.foo.ck', 'foo.ck'],
    ]
      .filter(([site, host]) => matchesOrigin({ site, url: '' }, host))
      .map(([site, host]) => `${site} x ${host}`);
    expect(errados).toEqual([]);
  });

  it('www.X com X sufixo público em entry.url também não casa a página X', () => {
    expect(matchesOrigin({ site: '', url: 'https://www.github.io/' }, 'github.io')).toBe(false);
    expect(matchesOrigin({ site: '', url: 'https://www.co.uk/' }, 'co.uk')).toBe(false);
  });

  it('www.X com X registrável continua casando a página X (controle da regra 2)', () => {
    expect(matchesOrigin({ site: 'www.mysite.github.io', url: '' }, 'mysite.github.io')).toBe(true);
    expect(matchesOrigin({ site: '', url: 'https://www.mysite.github.io/' }, 'mysite.github.io')).toBe(true);
    expect(matchesOrigin({ site: 'www.app.herokuapp.com', url: '' }, 'app.herokuapp.com')).toBe(true);
    expect(matchesOrigin({ site: 'www.bank.com', url: '' }, 'bank.com')).toBe(true);
    // A exceção da PSL: `www.ck` é registrável, então `www.www.ck` casa a página `www.ck`.
    expect(matchesOrigin({ site: 'www.www.ck', url: '' }, 'www.ck')).toBe(true);
  });

  it('www.X não vale além de X: outro subdomínio, outro domínio, www.com e www no meio do host não casam', () => {
    expect(matchesOrigin({ site: 'www.bank.com', url: '' }, 'bank.com')).toBe(true);
    const errados = [
      ['www.bank.com', 'm.bank.com'],
      ['www.bank.com', 'login.bank.com'],
      ['www.bank.com', 'evil.com'],
      ['www.com', 'com'],
      ['www.com.', 'com.'],
      ['www.bank.com.evil.com', 'bank.com'],
      ['sub.www.bank.com', 'bank.com'],
      // Só o PREFIXO `www.` vale: nem `www` sem ponto, nem `www.` no meio do host.
      ['sub.www.bank.com', 'sub.bank.com'],
      ['abcdwww.bank.com', 'www.bank.com'],
      ['www-bank.com', 'bank.com'],
      ['wwwxbank.com', 'bank.com'],
      ['www..com', '.com'],
    ]
      .filter(([site, host]) => matchesOrigin({ site, url: '' }, host))
      .map(([site, host]) => `${site} x ${host}`);
    expect(errados).toEqual([]);
  });
});

// P133 (b)(2) (Sessão 307, decisões do dono): a entrada cuja `url` ou `site` traz um esquema
// http(s) só aparece na origem dela. `https://X` só em https; `http://X` em http e na versão
// https com as portas padrão (upgrade); a porta EFETIVA (80 e 443 são as padrão) tem de ser
// igual. TODAS as origens http(s) da entrada têm de passar (`url` e `site`). Entrada sem esquema
// (`bank.com`, `url` vazia, `ftp://`) só olha o host, como antes.
describe('matchesPageOrigin (P133 (b)(2))', () => {
  const at = (url: string): PageOrigin => {
    const u = new URL(url);
    return {
      hostname: u.hostname,
      protocol: u.protocol === 'https:' ? 'https:' : 'http:',
      port: u.port === '' ? (u.protocol === 'https:' ? '443' : '80') : u.port,
    };
  };
  // Pares [url da entrada, URL da página] (o `site` da entrada vai vazio).
  const casam = (pares: Array<[string, string]>): string[] =>
    pares
      .filter(([entryUrl, page]) => !matchesPageOrigin({ site: '', url: entryUrl }, at(page)))
      .map(([entryUrl, page]) => `${entryUrl} x ${page}`);
  const naoCasam = (pares: Array<[string, string]>): string[] =>
    pares
      .filter(([entryUrl, page]) => matchesPageOrigin({ site: '', url: entryUrl }, at(page)))
      .map(([entryUrl, page]) => `${entryUrl} x ${page}`);

  it('casa quando esquema, host e porta são os da entrada (controles)', () => {
    const errados = casam([
      ['https://bank.com', 'https://bank.com'],
      ['http://bank.com', 'http://bank.com'],
      ['http://localhost:3000', 'http://localhost:3000'],
      ['https://bank.com:8443', 'https://bank.com:8443'],
      ['https://bank.com/login?x=1', 'https://bank.com'],
      ['https://bank.com', 'https://www.bank.com'],
      ['https://www.bank.com', 'https://bank.com'],
    ]);
    expect(errados, `deviam casar: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('a entrada https NÃO aparece em página http (o caminho da URL não importa)', () => {
    const errados = naoCasam([
      ['https://bank.com', 'http://bank.com'],
      ['https://bank.com/login?x=1', 'http://bank.com'],
      ['https://bank.com', 'http://www.bank.com'],
      ['https://www.bank.com', 'http://bank.com'],
      ['https://bank.com:8443', 'http://bank.com:8443'],
    ]);
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('a entrada http aparece na versão https com as portas padrão (upgrade), e só nela', () => {
    const faltam = casam([
      ['http://bank.com', 'https://bank.com'],
      ['http://bank.com:80', 'https://bank.com'],
      ['http://bank.com', 'https://www.bank.com'],
    ]);
    const sobram = naoCasam([
      ['http://bank.com:8080', 'https://bank.com'],
      ['http://bank.com', 'https://bank.com:8443'],
      ['http://bank.com:8080', 'https://bank.com:8080'],
      ['http://localhost:3000', 'https://localhost:3000'],
      ['http://localhost:3000', 'https://localhost'],
      // O upgrade é só de http para https: nem `https` com porta 80, nem página http em 443.
      ['https://bank.com:80', 'https://bank.com'],
      ['http://bank.com', 'http://bank.com:443'],
    ]);
    expect(faltam, `deviam casar: ${JSON.stringify(faltam)}`).toEqual([]);
    expect(sobram, `deviam ser recusados: ${JSON.stringify(sobram)}`).toEqual([]);
  });

  // `:80` e `:443` escritos já saem do `new URL` como porta vazia: estes pares provam o contrato
  // (a porta padrão escrita ou não é a mesma), não uma normalização do código do PR.
  it('a porta efetiva tem de ser igual (80 e 443 são as padrão e não precisam ser escritas)', () => {
    const faltam = casam([
      ['https://bank.com:443', 'https://bank.com'],
      ['https://bank.com', 'https://bank.com:443'],
      ['http://bank.com:80', 'http://bank.com'],
      ['http://bank.com', 'http://bank.com:80'],
    ]);
    const sobram = naoCasam([
      ['http://localhost:3000', 'http://localhost:4000'],
      ['http://localhost:3000', 'http://localhost'],
      ['https://bank.com', 'https://bank.com:8443'],
      ['https://bank.com:8443', 'https://bank.com'],
      ['https://bank.com', 'https://login.bank.com:8443'],
      ['http://bank.com', 'http://bank.com:8080'],
    ]);
    expect(faltam, `deviam casar: ${JSON.stringify(faltam)}`).toEqual([]);
    expect(sobram, `deviam ser recusados: ${JSON.stringify(sobram)}`).toEqual([]);
  });

  it('o host continua decidindo (a origem só restringe, nunca libera)', () => {
    const errados = naoCasam([
      ['https://bank.com', 'https://evil.com'],
      ['https://bank.com', 'https://bank.com.evil.com'],
      ['https://bank.com', 'https://com'],
    ]);
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('entrada sem esquema http(s) só olha o host, em qualquer esquema e porta (limite declarado)', () => {
    const entradas = [
      { site: 'bank.com', url: '' },
      { site: 'bank.com', url: 'bank.com' },
      { site: 'bank.com', url: 'ftp://bank.com' },
    ];
    const errados = entradas.flatMap((entrada) =>
      ['http://bank.com', 'http://bank.com:8443', 'https://bank.com', 'https://bank.com:8443']
        .filter((page) => !matchesPageOrigin(entrada, at(page)))
        .map((page) => `${JSON.stringify(entrada)} x ${page}`),
    );
    expect(errados, `deviam casar: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('o `site` com esquema também restringe (a `url` vazia não o liberta)', () => {
    expect(matchesPageOrigin({ site: 'https://bank.com', url: '' }, at('https://bank.com'))).toBe(true);
    expect(matchesPageOrigin({ site: 'https://bank.com', url: '' }, at('http://bank.com'))).toBe(false);
    expect(matchesPageOrigin({ site: 'https://bank.com:8443', url: '' }, at('https://bank.com'))).toBe(false);
  });

  it('a `url` com esquema restringe também o candidato do `site` sem esquema', () => {
    const entrada = { site: 'bank.com', url: 'https://bank.com' };
    expect(matchesPageOrigin(entrada, at('https://bank.com'))).toBe(true);
    expect(matchesPageOrigin(entrada, at('http://bank.com'))).toBe(false);
    expect(matchesPageOrigin(entrada, at('https://bank.com:8443'))).toBe(false);
  });

  it('TODAS as origens http(s) da entrada têm de passar (a interseção decide, nas duas ordens)', () => {
    const urlHttpsSiteHttp = { site: 'http://bank.com', url: 'https://bank.com' };
    const urlHttpSiteHttps = { site: 'https://bank.com', url: 'http://bank.com' };
    const urlHttpSiteOutraPorta = { site: 'https://bank.com:8443', url: 'http://bank.com' };
    expect(matchesPageOrigin(urlHttpsSiteHttp, at('https://bank.com'))).toBe(true);
    expect(matchesPageOrigin(urlHttpSiteHttps, at('https://bank.com'))).toBe(true);
    expect(matchesPageOrigin(urlHttpsSiteHttp, at('http://bank.com'))).toBe(false);
    expect(matchesPageOrigin(urlHttpSiteHttps, at('http://bank.com'))).toBe(false);
    expect(matchesPageOrigin(urlHttpSiteOutraPorta, at('http://bank.com'))).toBe(false);
  });

  // Caracterização (limites declarados, não aprovação): a decisão é a INTERSEÇÃO das origens,
  // e ela pode ficar vazia; a origem também não fica ligada ao host que casou; esquema fora de
  // http(s) e texto `host:porta` sem esquema não restringem nem casam.
  it('limites: interseção vazia, origem de outro host, esquema não http(s) e `host:porta` sem esquema', () => {
    // `url` e `site` com portas diferentes: nenhuma página casa, a entrada nunca aparece.
    const vazia = { site: 'https://bank.com', url: 'https://bank.com:8443' };
    expect(matchesPageOrigin(vazia, at('https://bank.com'))).toBe(false);
    expect(matchesPageOrigin(vazia, at('https://bank.com:8443'))).toBe(false);
    // A `url` aponta para OUTRO host (um SSO): a origem dela ainda restringe a página do `site`.
    const sso = { site: 'bank.com', url: 'https://sso.idp.com:8443' };
    expect(matchesPageOrigin(sso, at('https://bank.com'))).toBe(false);
    // `wss:` não é http(s): não restringe.
    const wss = { site: 'bank.com', url: 'wss://bank.com' };
    expect(matchesPageOrigin(wss, at('http://bank.com:8443'))).toBe(true);
    // `bank.com:8443` sem esquema vira o esquema `bank.com:` no `new URL`: não restringe.
    const semEsquema = { site: 'bank.com', url: 'bank.com:8443' };
    expect(matchesPageOrigin(semEsquema, at('http://bank.com:9999'))).toBe(true);
    // `site: localhost:3000` sem esquema: o host sai vazio e a entrada não casa em lugar nenhum
    // (já era assim antes do PR).
    expect(matchesPageOrigin({ site: 'localhost:3000', url: '' }, at('http://localhost:3000'))).toBe(false);
  });
});
