import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeAllowlist, siteOf } from '../src/allowlist.ts';
import { decodeHtml, fetchPage } from '../src/fetcher.ts';
import { decodeEntities, extractPageMeta, robotsDirectives, scanTags, sniffCharset } from '../src/html.ts';
import { looksLikeHtml, normalizeUrl, robotsPath } from '../src/url.ts';
import { WarcWriter, readWarcRecord } from '../src/warc.ts';

describe('allowlist', () => {
  const allowed = makeAllowlist({ blocked: ['removed.gov.br'] });

  it('lets public bodies and listed universities in', () => {
    for (const host of ['www.gov.br', 'www12.senado.leg.br', 'portal.stf.jus.br', 'www.mpf.mp.br', 'ufam.edu.br', 'www.comvest.unicamp.br', 'ufmg.br', 'wikimedia.org.br']) {
      expect(allowed(host), host).toBe(true);
    }
  });

  it('keeps companies and everything else out', () => {
    for (const host of ['www.loja.com.br', 'com.br', 'empresa.net.br', 'x.emp.br', 'fulano.nom.br', 'example.com', 'gov.br', 'notgov.br', 'fakegov.br', 'unicamp.br.evil.com', 'ufmg.br.com.br']) {
      expect(allowed(host), host).toBe(false);
    }
  });

  it('keeps out systems whose pages are about people (court cases, payroll portals)', () => {
    for (const host of ['pje.trt9.jus.br', 'pje-consulta.tjce.jus.br', 'esaj.tjsp.jus.br', 'consultasaj.tjam.jus.br', 'eproc1.trf4.jus.br', 'projudi.tjpr.jus.br', 'consulta.cnmp.mp.br', 'sei.ufpr.br', 'transparencia.mpf.mp.br', 'www.transparencia.ba.gov.br']) {
      expect(allowed(host), host).toBe(false);
    }
    for (const host of ['www.tjsp.jus.br', 'www.transparencia.org.br', 'transparenciainternacional.org.br', 'www.consumidor.gov.br', 'portal.stf.jus.br']) {
      expect(allowed(host), host).toBe(true);
    }
  });

  it('honors removal requests by suffix', () => {
    expect(allowed('removed.gov.br')).toBe(false);
    expect(allowed('www.removed.gov.br')).toBe(false);
    expect(allowed('notremoved.gov.br')).toBe(true);
  });

  it('rejects things that are not hostnames', () => {
    expect(allowed('ex ample.gov.br')).toBe(false);
    expect(allowed('ação.gov.br')).toBe(false);
    expect(allowed('www.gov.br.')).toBe(true);
  });
});

describe('siteOf', () => {
  it('groups an institution and all its subdomains', () => {
    expect(siteOf('www.prograd.ufpr.br')).toBe('ufpr.br');
    expect(siteOf('ufpr.br')).toBe('ufpr.br');
    expect(siteOf('www.comvest.unicamp.br')).toBe('unicamp.br');
    expect(siteOf('portal.ufam.edu.br')).toBe('ufam.edu.br');
  });

  it('keeps one label in front of a public suffix', () => {
    expect(siteOf('portal.inmet.gov.br')).toBe('inmet.gov.br');
    expect(siteOf('www.gov.br')).toBe('www.gov.br');
    expect(siteOf('www12.senado.leg.br')).toBe('senado.leg.br');
    expect(siteOf('WWW.IBGE.GOV.BR.')).toBe('ibge.gov.br');
  });
});

describe('normalizeUrl', () => {
  it('resolves relative links and drops fragments, default ports and tracking', () => {
    expect(normalizeUrl('../b?utm_source=x#top', 'https://WWW.Gov.BR:443/a/c/')).toBe('https://www.gov.br/a/b');
    expect(normalizeUrl('/x?id=2&utm_medium=y', 'http://ufmg.br:80/')).toBe('http://ufmg.br/x?id=2');
  });

  it('refuses non-http schemes, credentials and very long URLs', () => {
    expect(normalizeUrl('mailto:a@b.gov.br')).toBeNull();
    expect(normalizeUrl('javascript:void(0)', 'https://x.gov.br/')).toBeNull();
    expect(normalizeUrl('https://user:pw@x.gov.br/')).toBeNull();
    expect(normalizeUrl(`https://x.gov.br/${'a'.repeat(600)}`)).toBeNull();
    expect(normalizeUrl('::not a url')).toBeNull();
  });

  it('knows non-HTML extensions and the robots path', () => {
    expect(looksLikeHtml('https://x.gov.br/edital.PDF')).toBe(false);
    expect(looksLikeHtml('https://x.gov.br/noticia.html')).toBe(true);
    expect(looksLikeHtml('https://x.gov.br/pagina')).toBe(true);
    expect(robotsPath('https://x.gov.br/a/b?c=1')).toBe('/a/b?c=1');
  });
});

describe('html scanner', () => {
  it('finds links, base, canonical and skips scripts and comments', () => {
    const html = `<!doctype html><html><head><base href="/sub/"><link rel="canonical" href="https://x.gov.br/c">
      <script>var s = '<a href="/in-script">';</script><style>a{}</style></head>
      <body><!-- <a href="/in-comment"> --><a href=/one>1</a><A HREF='two?x=1&amp;y=2'>2</A>
      <a href="/skip" rel="nofollow">n</a><a title="no href">x</a><area href="/map"></body></html>`;
    const meta = extractPageMeta(html, 'searchbr');
    expect(meta.links).toEqual(['/one', 'two?x=1&y=2', '/map']);
    expect(meta.base).toBe('/sub/');
    expect(meta.canonical).toBe('https://x.gov.br/c');
    expect(meta.noindex).toBe(false);
  });

  it('handles ">" inside quoted attributes and unterminated markup', () => {
    const tags = [...scanTags('<a title="a > b" href="/ok">x</a><div')];
    expect(tags[0]!.attrs.get('href')).toBe('/ok');
    expect([...scanTags('<script>never closed <a href="/x">')].map((t) => t.name)).toEqual(['script']);
  });

  it('reads robots meta for everyone or for us only', () => {
    expect(extractPageMeta('<meta name="robots" content="noindex, nofollow">', 'searchbr')).toMatchObject({ noindex: true, nofollow: true });
    expect(extractPageMeta('<meta name="ROBOTS" content="none">', 'searchbr')).toMatchObject({ noindex: true, nofollow: true });
    expect(extractPageMeta('<meta name="searchbr" content="noindex">', 'searchbr')).toMatchObject({ noindex: true, nofollow: false });
    expect(extractPageMeta('<meta name="googlebot" content="noindex">', 'searchbr')).toMatchObject({ noindex: false });
  });

  it('reads X-Robots-Tag with and without an agent prefix', () => {
    expect(robotsDirectives('noindex', 'searchbr')).toEqual({ noindex: true, nofollow: false });
    expect(robotsDirectives('googlebot: noindex', 'searchbr')).toEqual({ noindex: false, nofollow: false });
    expect(robotsDirectives('searchbr: nofollow', 'searchbr')).toEqual({ noindex: false, nofollow: true });
    expect(robotsDirectives('unavailable_after: 2030-01-01, noindex', 'searchbr')).toEqual({ noindex: true, nofollow: false });
  });

  it('decodes entities', () => {
    expect(decodeEntities('a&amp;b &#231;&#xE3;o &nbsp;&unknown;')).toBe('a&b ção \u00a0&unknown;');
    expect(decodeEntities('S&atilde;o Jos&eacute; &Agrave; &ccedil; 1&ordm; &frac12; &yuml;')).toBe('São José À ç 1º ½ ÿ');
  });
});

describe('charset', () => {
  it('sniffs meta charset and http-equiv', () => {
    expect(sniffCharset('<meta charset="ISO-8859-1">')).toBe('iso-8859-1');
    expect(sniffCharset('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">')).toBe('windows-1252');
    expect(sniffCharset('<p>nothing</p>')).toBeUndefined();
  });

  it('decodes Latin-1 pages that many public sites still serve', () => {
    const bytes = new Uint8Array([...new TextEncoder().encode('<meta charset="iso-8859-1"><p>'), 0x61, 0xe7, 0xe3, 0x6f]);
    expect(decodeHtml(bytes, 'text/html')).toContain('ação');
    expect(decodeHtml(new TextEncoder().encode('ação'), 'text/html; charset=utf-8')).toBe('ação');
    expect(decodeHtml(new Uint8Array([0xe7]), 'text/html; charset=nonsense')).toBe('ç');
  });
});

describe('fetchPage limits', () => {
  const opts = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>) => ({ userAgent: 'test', timeoutMs: 100, maxBytes: 1000, fetch: fetchImpl });

  it('cuts the body at the size cap without buffering the rest', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(400).fill(97));
        if (pulled > 100) controller.close();
      },
    });
    const r = await fetchPage('https://x.gov.br/', opts(() => Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/html' } }))));
    expect(r.kind).toBe('page');
    if (r.kind === 'page') {
      expect(r.body.length).toBe(1000);
      expect(r.truncated).toBe(true);
    }
    expect(pulled).toBeLessThan(10);
  });

  it('returns redirects instead of following them, and skips non-HTML', async () => {
    const red = await fetchPage('https://x.gov.br/', opts(() => Promise.resolve(new Response(null, { status: 301, headers: { location: '/new' } }))));
    expect(red).toEqual({ kind: 'redirect', status: 301, location: '/new' });
    const pdf = await fetchPage('https://x.gov.br/', opts(() => Promise.resolve(new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }))));
    expect(pdf.kind).toBe('not-html');
  });

  it('times out', async () => {
    const hang = (_u: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error)));
    const r = await fetchPage('https://x.gov.br/', opts(hang));
    expect(r.kind).toBe('network-error');
  });
});

describe('WARC', () => {
  it('writes records that read back alone by offset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-warc-'));
    const w = new WarcWriter(dir);
    const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
    const a = w.write('https://a.gov.br/', 200, headers, new TextEncoder().encode('<p>primeira</p>'), new Date('2026-12-26T12:00:00Z'));
    const b = w.write('https://b.gov.br/', 200, headers, new TextEncoder().encode('<p>segunda ação</p>'), new Date('2026-12-26T12:00:05Z'));
    expect(b.offset).toBe(a.length);
    const rb = readWarcRecord(b.file, b.offset, b.length);
    expect(new TextDecoder().decode(rb.body)).toBe('<p>segunda ação</p>');
    expect(rb.warc).toContain('WARC-Target-URI: https://b.gov.br/');
    expect(rb.warc).toContain(`WARC-Payload-Digest: sha256:${b.sha256}`);
    expect(rb.http).toContain('HTTP/1.1 200');
    expect(new TextDecoder().decode(readWarcRecord(a.file, a.offset, a.length).body)).toBe('<p>primeira</p>');
  });
});
