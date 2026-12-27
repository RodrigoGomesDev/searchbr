import { describe, expect, it } from 'vitest';
import { makeAllowlist, siteOf } from '../src/allowlist.ts';
import { worthReading } from '../src/url.ts';

describe('the world list', () => {
  const world = makeAllowlist({ curated: ['www.nasa.gov', 'g1.globo.com'], publicBr: false, blocked: ['gone.example'] });

  it('lets in the hand-picked hosts and nothing around them', () => {
    expect(world('nasa.gov')).toBe(true);
    expect(world('www.nasa.gov')).toBe(true);
    expect(world('g1.globo.com')).toBe(true);
    expect(world('shop.nasa.gov')).toBe(false);
    expect(world('globo.com')).toBe(false);
    expect(world('www.gov.br')).toBe(false);
  });

  it('still obeys a removal request', () => {
    expect(makeAllowlist({ curated: ['gone.example'], blocked: ['gone.example'] })('gone.example')).toBe(false);
  });

  it('adds to the Brazilian public web without opening company sites', () => {
    const both = makeAllowlist({ curated: ['g1.globo.com'] });
    expect(both('www.ibge.gov.br')).toBe(true);
    expect(both('g1.globo.com')).toBe(true);
    expect(both('loja.example.com.br')).toBe(false);
  });

  it('shares one wait among the hosts of a site', () => {
    expect(siteOf('science.nasa.gov')).toBe('nasa.gov');
    expect(siteOf('ge.globo.com')).toBe('globo.com');
    expect(siteOf('brasilescola.uol.com.br')).toBe('uol.com.br');
    expect(siteOf('www.bbc.co.uk')).toBe('bbc.co.uk');
  });

  it('skips other languages, query strings and pages about account holders', () => {
    expect(worthReading('https://developer.mozilla.org/en-US/docs/Web')).toBe(true);
    expect(worthReading('https://www.dw.com/pt-br/ciencia')).toBe(true);
    expect(worthReading('https://developer.mozilla.org/ja/docs/Web')).toBe(false);
    expect(worthReading('https://developer.mozilla.org/zh-CN/docs/Web')).toBe(false);
    expect(worthReading('https://example.org/list?page=2')).toBe(false);
    expect(worthReading('https://example.org/author/someone')).toBe(false);
    expect(worthReading('https://example.org/login')).toBe(false);
  });
});
