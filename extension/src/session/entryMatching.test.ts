import { describe, expect, it } from 'vitest';
import { matchesOrigin } from './entryMatching';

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
  it('NÃO bate quando a entrada é um subdomínio da página atual (premissa: o sentido oposto bate)', () => {
    expect(matchesOrigin({ site: 'github.com', url: '' }, 'www.github.com')).toBe(true);
    expect(matchesOrigin({ site: 'www.github.com', url: '' }, 'github.com')).toBe(false);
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
});
