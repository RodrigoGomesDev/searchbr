/**
 * The crawler against a small fake web (in memory, no sockets): robots rules, a redirect loop, nofollow, noindex,
 * a slow site, a site that answers 429, a site whose robots.txt fails, and links to a company site that must
 * never be requested.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeAllowlist, siteOf } from '../src/allowlist.ts';
import { Crawler, type CrawlEvent } from '../src/crawler.ts';
import { Frontier } from '../src/frontier.ts';
import { readWarcRecord } from '../src/warc.ts';

type Handler = (path: string, init: RequestInit) => Response | Promise<Response>;

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const text = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain' } });
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

function fakeWeb() {
  let betaHits = 0;
  const sites: Record<string, Handler> = {
    'www.alpha.gov.br': (path) => {
      switch (path) {
        case '/robots.txt':
          return text('User-agent: *\nDisallow: /private\n');
        case '/':
          return html(`<a href="/a">a</a> <a href="/private/x">p</a> <a href="/edital.pdf">pdf</a>
            <a href="https://www.loja.com.br/oferta">loja</a> <a href="https://www.beta.edu.br/">beta</a>
            <a href="/loop1">loop</a> <a href="/noindex">ni</a> <a href="/header-noindex">hn</a> <a href="/big">big</a>
            <a href="https://slow.ufmg.br/">slow</a> <a href="https://broken.org.br/">broken</a>`);
        case '/a':
          return html('<meta name="robots" content="nofollow"><a href="/hidden">hidden</a>');
        case '/loop1':
          return redirect('/loop2');
        case '/loop2':
          return redirect('/loop1');
        case '/noindex':
          return html('<meta name="robots" content="noindex"><a href="/from-noindex">x</a>');
        case '/from-noindex':
          return html('<p>found through a noindex page</p>');
        case '/header-noindex':
          return html('<p>x</p>', { 'x-robots-tag': 'noindex' });
        case '/big':
          return html(`<p>${'a'.repeat(5000)}</p>`);
        default:
          return text('not found', 404);
      }
    },
    'www.beta.edu.br': (path) => {
      if (path === '/robots.txt') return text('User-agent: searchbr\nCrawl-delay: 0.1\n');
      if (path === '/') return ++betaHits <= 2 ? text('slow down', 429) : html('<p>beta ok</p><a href="https://www.alpha.gov.br/">back</a>');
      return text('not found', 404);
    },
    'slow.ufmg.br': (path, init) => {
      if (path === '/robots.txt') return text('', 404);
      return new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    },
    'broken.org.br': (path) => (path === '/robots.txt' ? text('oops', 503) : html('<p>must not be fetched</p>')),
  };

  const log: { url: string; at: number }[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    log.push({ url, at: Date.now() });
    const u = new URL(url);
    const site = sites[u.hostname];
    if (!site) throw new TypeError(`fetch failed: no fake site for ${u.hostname}`);
    return site(u.pathname + u.search, init);
  };
  return { fetchImpl, log };
}

describe('crawl against a fake web', () => {
  it('obeys every rule and stores what it should', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-crawl-'));
    const frontier = new Frontier(join(dir, 'frontier.sqlite'));
    const { WarcWriter } = await import('../src/warc.ts');
    const { fetchImpl, log } = fakeWeb();
    const events: CrawlEvent[] = [];
    const delay = 60;
    const crawler = new Crawler({
      frontier,
      warc: new WarcWriter(join(dir, 'warc')),
      isHostAllowed: makeAllowlist({ extra: ['alpha.gov.br'] }),
      budget: 100,
      perHostDelayMs: delay,
      timeoutMs: 150,
      maxBytes: 2000,
      fetch: fetchImpl,
      onEvent: (e) => events.push(e),
    });
    expect(crawler.seed(['https://www.alpha.gov.br/', 'https://www.loja.com.br/'])).toBe(1);

    const result = await crawler.run();
    expect(result.reason).toBe('done');

    const requested = log.map((l) => l.url);
    // Never a company site, never a disallowed path, never a nofollow target, never a PDF, nothing past a 503 robots.
    expect(requested.some((u) => u.includes('com.br'))).toBe(false);
    expect(requested.some((u) => u.includes('/private'))).toBe(false);
    expect(requested.some((u) => u.includes('/hidden'))).toBe(false);
    expect(requested.some((u) => u.endsWith('.pdf'))).toBe(false);
    expect(requested.filter((u) => u.startsWith('https://broken.org.br'))).toEqual(['https://broken.org.br/robots.txt']);

    // One robots.txt per host, fetched before anything else on that host.
    for (const host of ['www.alpha.gov.br', 'www.beta.edu.br', 'slow.ufmg.br', 'broken.org.br']) {
      const own = requested.filter((u) => new URL(u).hostname === host);
      expect(own[0], host).toBe(`https://${host}/robots.txt`);
      expect(own.filter((u) => u.endsWith('/robots.txt'))).toHaveLength(1);
    }

    // The wait between two requests to the same host is respected (small slack for timers).
    const byHost = new Map<string, number[]>();
    for (const l of log) {
      const h = new URL(l.url).hostname;
      byHost.set(h, [...(byHost.get(h) ?? []), l.at]);
    }
    for (const [host, times] of byHost) {
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!, host).toBeGreaterThanOrEqual(delay - 5);
    }

    // Statuses in the frontier.
    const status = (url: string) => (frontier.db.prepare('SELECT status FROM frontier WHERE url = ?').get(url) as { status: string } | undefined)?.status;
    expect(status('https://www.alpha.gov.br/')).toBe('fetched');
    expect(status('https://www.alpha.gov.br/private/x')).toBe('robots_denied');
    expect(status('https://www.alpha.gov.br/edital.pdf')).toBe('skipped');
    expect(status('https://www.alpha.gov.br/hidden')).toBeUndefined();
    expect(status('https://www.alpha.gov.br/loop1')).toBe('redirect');
    expect(status('https://www.alpha.gov.br/loop2')).toBe('redirect');
    expect(status('https://www.alpha.gov.br/noindex')).toBe('noindex');
    expect(status('https://www.alpha.gov.br/from-noindex')).toBe('fetched'); // noindex still lets links be followed
    expect(status('https://www.alpha.gov.br/header-noindex')).toBe('noindex');
    expect(status('https://www.beta.edu.br/')).toBe('fetched'); // after two 429s
    expect(status('https://slow.ufmg.br/')).toBe('failed'); // timed out twice
    expect(status('https://broken.org.br/')).toBe('robots_denied');
    expect(status('https://www.loja.com.br/oferta')).toBeUndefined();

    expect(events.filter((e) => e.type === 'backoff')).toHaveLength(2);
    expect(requested.filter((u) => u === 'https://slow.ufmg.br/')).toHaveLength(2);

    // Stored pages: no noindex page in the archive, the big page cut at the cap, bodies readable by offset.
    const fetched = frontier.db.prepare('SELECT url, bytes, warc_file, warc_offset, warc_length FROM fetches ORDER BY url').all() as {
      url: string;
      bytes: number;
      warc_file: string;
      warc_offset: number;
      warc_length: number;
    }[];
    expect(fetched.map((f) => f.url)).toEqual([
      'https://www.alpha.gov.br/',
      'https://www.alpha.gov.br/a', // nofollow, but still indexable
      'https://www.alpha.gov.br/big',
      'https://www.alpha.gov.br/from-noindex',
      'https://www.beta.edu.br/',
    ]);
    expect(fetched.find((f) => f.url.endsWith('/big'))!.bytes).toBe(2000);
    const beta = fetched.find((f) => f.url === 'https://www.beta.edu.br/')!;
    expect(new TextDecoder().decode(readWarcRecord(beta.warc_file, beta.warc_offset, beta.warc_length).body)).toContain('beta ok');

    // Links are kept only between allowlisted hosts.
    const links = frontier.db.prepare("SELECT dst_url FROM links WHERE src_url = 'https://www.alpha.gov.br/'").all() as { dst_url: string }[];
    expect(links.some((l) => l.dst_url.includes('com.br'))).toBe(false);
    expect(links.map((l) => l.dst_url)).toContain('https://www.beta.edu.br/');
    frontier.close();
  }, 20_000);

  it('stops at the budget and resumes from the saved frontier', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-resume-'));
    const { WarcWriter } = await import('../src/warc.ts');
    const pages = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/p${i}">${i}</a>`).join('');
    const fetchImpl = (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return Promise.resolve(text('', 404));
      return Promise.resolve(html(path === '/' ? pages(6) : `<p>${path}</p>`));
    };
    const make = (budget: number) =>
      new Crawler({
        frontier: new Frontier(join(dir, 'f.sqlite')),
        warc: new WarcWriter(join(dir, 'warc')),
        isHostAllowed: makeAllowlist(),
        budget,
        perHostDelayMs: 5,
        fetch: fetchImpl,
      });
    const first = make(3);
    first.seed(['https://www.resume.gov.br/']);
    expect(await first.run()).toEqual({ stored: 3, reason: 'budget' });
    const second = make(100);
    expect(await second.run()).toEqual({ stored: 4, reason: 'done' });
  }, 20_000);

  it('shares one wait among all hosts of the same site', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-site-'));
    const { WarcWriter } = await import('../src/warc.ts');
    const log: { host: string; at: number }[] = [];
    const subs = ['a', 'b', 'c', 'd'].map((s) => `https://${s}.ufpr.br/`);
    const fetchImpl = (url: string) => {
      const u = new URL(url);
      log.push({ host: u.hostname, at: Date.now() });
      if (u.pathname === '/robots.txt') return Promise.resolve(text('', 404));
      return Promise.resolve(html(u.hostname === 'www.ufpr.br' ? subs.map((s) => `<a href="${s}">x</a>`).join('') : '<p>ok</p>'));
    };
    const delay = 40;
    const crawler = new Crawler({
      frontier: new Frontier(join(dir, 'f.sqlite'), { domainOf: (h) => siteOf(h) }),
      warc: new WarcWriter(join(dir, 'warc')),
      isHostAllowed: makeAllowlist(),
      budget: 100,
      perHostDelayMs: delay,
      fetch: fetchImpl,
    });
    crawler.seed(['https://www.ufpr.br/']);
    expect(await crawler.run()).toEqual({ stored: 5, reason: 'done' });
    expect(log).toHaveLength(10); // 5 robots.txt + 5 pages
    for (let i = 1; i < log.length; i++) expect(log[i]!.at - log[i - 1]!.at).toBeGreaterThanOrEqual(delay - 5);
  }, 20_000);

  it('drops queued URLs whose host the allowlist no longer accepts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-stricter-'));
    const { WarcWriter } = await import('../src/warc.ts');
    const frontier = new Frontier(join(dir, 'f.sqlite'));
    frontier.add('https://pje.trt9.jus.br/consulta', 'pje.trt9.jus.br', 0, null); // queued by an older, looser list
    const crawler = new Crawler({
      frontier,
      warc: new WarcWriter(join(dir, 'warc')),
      isHostAllowed: makeAllowlist(),
      budget: 10,
      fetch: () => Promise.reject(new Error('must not fetch')),
    });
    expect(await crawler.run()).toEqual({ stored: 0, reason: 'done' });
    expect((frontier.db.prepare('SELECT status FROM frontier').get() as { status: string }).status).toBe('skipped');
  });

  it('stops on the signal without spinning, letting requests in flight finish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-signal-'));
    const { WarcWriter } = await import('../src/warc.ts');
    const controller = new AbortController();
    let finished = 0;
    const slowFetch = async (url: string) => {
      if (url.endsWith('/robots.txt')) return text('', 404);
      controller.abort(); // Ctrl-C arrives while this request is in flight
      await new Promise((r) => setTimeout(r, 300));
      finished++;
      return html('<p>done</p>');
    };
    const crawler = new Crawler({
      frontier: new Frontier(join(dir, 'f.sqlite')),
      warc: new WarcWriter(join(dir, 'warc')),
      isHostAllowed: makeAllowlist(),
      budget: 10,
      perHostDelayMs: 1,
      fetch: slowFetch,
      signal: controller.signal,
    });
    crawler.seed(['https://a.gov.br/', 'https://b.gov.br/']);
    const before = process.memoryUsage().heapUsed;
    expect(await crawler.run()).toMatchObject({ reason: 'signal' });
    expect(finished).toBeGreaterThan(0);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50 * 1024 * 1024);
  });

  it('stops when free disk is low', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-disk-'));
    const { WarcWriter } = await import('../src/warc.ts');
    const crawler = new Crawler({
      frontier: new Frontier(join(dir, 'f.sqlite')),
      warc: new WarcWriter(join(dir, 'warc')),
      isHostAllowed: makeAllowlist(),
      budget: 10,
      freeBytes: () => 1024,
      fetch: () => Promise.reject(new Error('must not fetch')),
    });
    crawler.seed(['https://www.disk.gov.br/']);
    expect(await crawler.run()).toEqual({ stored: 0, reason: 'disk' });
  });
});
