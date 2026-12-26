import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchIndex } from '@searchbr/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { firstRelevant, isFrontPage, isRelevant, parseJudged, summarize } from '../src/eval.ts';
import { FileSource } from '../src/files.ts';
import { IndexBuilder } from '../src/indexer.ts';
import { LinkGraph, pageRank, rankBytes } from '../src/linkgraph.ts';
import { extractLinks } from '../src/links.ts';

const page = (body: string) => ({ title: '', headings: '', body });

describe('extractLinks', () => {
  it('reads href and text, image alt text, and resolves against the page or <base>', () => {
    const links = extractLinks(
      `<a href="/sobre">Sobre o &quot;INMET&quot;</a>
       <a href='https://www.gov.br/saude/#topo'><img src="x.png" alt="Ministério da Saúde"></a>
       <a href=contato title="Fale conosco"></a>
       <script>document.write('<a href="/nao">não</a>')</script><!-- <a href="/comentario">x</a> -->
       <a href="mailto:x@y.br">e-mail</a><a href="javascript:void(0)">js</a>`,
      'https://portal.inmet.gov.br/inicio/',
      'searchbr',
    );
    expect(links).toEqual([
      { url: 'https://portal.inmet.gov.br/sobre', text: 'Sobre o "INMET"' },
      { url: 'https://www.gov.br/saude/', text: 'Ministério da Saúde' },
      { url: 'https://portal.inmet.gov.br/inicio/contato', text: 'Fale conosco' },
    ]);
    expect(extractLinks('<base href="https://x.gov.br/a/"><a href="b">B</a>', 'https://y.gov.br/', 'searchbr')[0]!.url).toBe('https://x.gov.br/a/b');
  });

  it('honours nofollow on a link and on the whole page', () => {
    expect(extractLinks('<a rel="nofollow" href="/a">a</a><a href="/b">b</a>', 'https://x.gov.br/', 'searchbr').map((l) => l.url)).toEqual(['https://x.gov.br/b']);
    expect(extractLinks('<meta name="robots" content="noindex, nofollow"><a href="/b">b</a>', 'https://x.gov.br/', 'searchbr')).toEqual([]);
    expect(extractLinks('<meta name="searchbr" content="nofollow"><a href="/b">b</a>', 'https://x.gov.br/', 'searchbr')).toEqual([]);
    expect(extractLinks('<meta name="otherbot" content="nofollow"><a href="/b">b</a>', 'https://x.gov.br/', 'searchbr')).toHaveLength(1);
  });
});

describe('PageRank', () => {
  it('matches the values worked out by hand', () => {
    // A -> B, A -> C, B -> C, C -> A with damping 0.85 (the example in Page and Brin's paper).
    const { rank } = pageRank(3, Int32Array.from([0, 0, 1, 2]), Int32Array.from([1, 2, 2, 0]), Float64Array.from([1, 1, 1, 1]));
    const a = 0.128625 / 0.3316875;
    expect(rank[0]).toBeCloseTo(a, 8);
    expect(rank[1]).toBeCloseTo(0.05 + 0.425 * a, 8);
    expect(rank[2]).toBeCloseTo(0.0925 + 0.78625 * a, 8);
  });

  it('is uniform on a cycle and spreads the rank of pages with no links out', () => {
    const cycle = pageRank(3, Int32Array.from([0, 1, 2]), Int32Array.from([1, 2, 0]), Float64Array.from([1, 1, 1])).rank;
    for (const r of cycle) expect(r).toBeCloseTo(1 / 3, 10);
    // 0 -> 1, and 1 links nowhere: nothing is lost.
    const dangling = pageRank(2, Int32Array.from([0]), Int32Array.from([1]), Float64Array.from([1])).rank;
    expect(dangling[0]! + dangling[1]!).toBeCloseTo(1, 10);
    expect(dangling[1]).toBeGreaterThan(dangling[0]!);
  });

  it('weights: a lighter link passes less', () => {
    // 0 links to 1 (weight 1) and 2 (weight 0.25).
    const { rank } = pageRank(3, Int32Array.from([0, 0]), Int32Array.from([1, 2]), Float64Array.from([1, 0.25]));
    expect(rank[1]).toBeGreaterThan(rank[2]!);
  });

  it('always sums to 1 and stays positive (random graphs)', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), fc.array(fc.tuple(fc.nat(29), fc.nat(29)), { maxLength: 120 }), (n, pairs) => {
        const edges = pairs.filter(([a, b]) => a < n && b < n);
        const { rank } = pageRank(n, Int32Array.from(edges.map((e) => e[0])), Int32Array.from(edges.map((e) => e[1])), new Float64Array(edges.length).fill(1));
        expect(rank.reduce((s, r) => s + r, 0)).toBeCloseTo(1, 8);
        for (const r of rank) expect(r).toBeGreaterThan(0);
      }),
    );
  });

  it('log-scales to bytes: lowest 0, highest 255, order kept', () => {
    const bytes = rankBytes(Float64Array.from([0.1, 0.6, 0.3]));
    expect([...bytes]).toEqual([0, 255, bytes[2]]);
    expect(bytes[2]).toBeGreaterThan(0);
    expect(bytes[2]).toBeLessThan(255);
    expect([...rankBytes(Float64Array.from([0.5, 0.5]))]).toEqual([0, 0]);
  });
});

describe('LinkGraph', () => {
  it('counts anchor words once per linking site, ignores same-site anchors and noise, follows redirects', () => {
    const g = new LinkGraph();
    const urls = ['https://portal.inmet.gov.br/', 'https://a.org.br/1', 'https://a.org.br/2', 'https://b.edu.br/', 'https://portal.inmet.gov.br/sobre'];
    const docOf = new Map(urls.map((u, i) => [u, i]));
    g.addPage(0, urls[0]!, [{ url: 'https://portal.inmet.gov.br/sobre', text: 'Sobre o INMET' }, { url: urls[0]!, text: 'Início' }]);
    g.addPage(1, urls[1]!, [{ url: 'http://inmet.gov.br/', text: 'INMET: clique aqui' }]);
    g.addPage(2, urls[2]!, [{ url: 'https://portal.inmet.gov.br/', text: 'inmet previsão' }]);
    g.addPage(3, urls[3]!, [{ url: 'https://portal.inmet.gov.br/', text: 'Instituto Nacional de Meteorologia (INMET)' }]);
    g.addPage(4, urls[4]!, []);
    const data = g.finish(5, docOf, new Map([['http://inmet.gov.br/', 'https://portal.inmet.gov.br/']]));

    expect(data.anchors.get('inmet')).toEqual(new Map([[0, 2]])); // a.org.br (twice) and b.edu.br
    expect(data.anchors.get('previsao')).toEqual(new Map([[0, 1]]));
    expect(data.anchors.has('clique')).toBe(false);
    expect(data.anchors.has('sobre')).toBe(false); // the only link with "sobre" is inside the same site
    expect(data.linkingSites[0]).toBe(2);
    expect(data.linkingPages[0]).toBe(3);
    expect(data.edges).toBe(4); // self-link dropped
    expect(data.crossSite).toBe(3);
    expect(data.ranks[0]).toBeGreaterThan(data.ranks[1]!); // linked by three pages; page 1 by none
    expect(data.anchorLength[0]).toBe([...data.anchors.values()].reduce((s, m) => s + (m.get(0) ?? 0), 0));
  });
});

describe('ranking with links (end to end)', () => {
  it('finds a page by what other sites call it, and lifts the page they link to', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-links-'));
    const b = new IndexBuilder();
    const home = 'https://portal.inmet.gov.br/';
    // The front page says little; a deep page repeats the word. Three other sites link to the front page as "INMET".
    b.add(home, { title: 'Portal', headings: '', body: 'Bem-vindo ao portal de meteorologia do inmet.' });
    b.add('https://portal.inmet.gov.br/noticias/1', page('O inmet publicou o boletim. Segundo o inmet, chove amanhã. Dados do inmet.'), [{ url: home, text: 'Início' }]);
    for (const site of ['a.org.br', 'b.edu.br', 'c.gov.br']) b.add(`https://${site}/`, page(`Página de ${site} sobre clima e chuva.`), [{ url: home, text: 'Instituto Nacional de Meteorologia' }]);
    b.write(dir);
    const index = await SearchIndex.open(new FileSource(dir));

    // "meteorologia nacional": the front page is found through the anchor words alone for "nacional".
    const byAnchor = await index.search('instituto nacional');
    expect(byAnchor.results[0]!.url).toBe(home);
    expect(byAnchor.results[0]!.why[0]!.fields.map((f) => f.field)).toEqual(['anchor']);
    expect(byAnchor.results[0]!.linkingSites).toBe(3);

    // By words alone the page that repeats "inmet" wins; with links weighing enough, the linked front page does.
    const wordsOnly = await index.search('inmet', { links: 0 });
    const withLinks = await index.search('inmet', { links: 1 });
    expect(wordsOnly.results[0]!.url).toBe('https://portal.inmet.gov.br/noticias/1');
    expect(wordsOnly.results.every((r) => r.links === 0)).toBe(true);
    expect(withLinks.results[0]!.url).toBe(home);
    for (const r of withLinks.results) expect(r.score).toBeCloseTo(r.words + r.links, 10);
    expect(withLinks.reads.some((r) => r.file === 'rank.bin')).toBe(false); // read once at open, not per query
  });

  it('skips a second page with the same title on the same site', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-dup-'));
    const b = new IndexBuilder();
    b.add('https://x.gov.br/a', { title: 'Instituto X', headings: '', body: 'chuva forte hoje' });
    b.add('https://x.gov.br/b', { title: 'Instituto  X', headings: '', body: 'chuva fraca amanhã' });
    b.add('https://y.gov.br/', { title: 'Y', headings: '', body: 'chuva' });
    b.write(dir);
    const out = await (await SearchIndex.open(new FileSource(dir))).search('chuva');
    expect(out.results.map((r) => r.url).filter((u) => u.startsWith('https://x.gov.br'))).toHaveLength(1);
  });
});

describe('eval helpers', () => {
  it('parses the judged set and matches sites, subdomains and paths', () => {
    const judged = parseJudged('# comment\ninmet\tnav\tinmet.gov.br\nsaude\tinfo\twww.gov.br/saude, fiocruz.br\n');
    expect(judged).toEqual([
      { query: 'inmet', kind: 'nav', relevant: ['inmet.gov.br'] },
      { query: 'saude', kind: 'info', relevant: ['www.gov.br/saude', 'fiocruz.br'] },
    ]);
    expect(() => parseJudged('x\tother\ty')).toThrow(/bad line/);
    expect(isRelevant('https://portal.inmet.gov.br/sobre', ['inmet.gov.br'])).toBe(true);
    expect(isRelevant('https://notinmet.gov.br/', ['inmet.gov.br'])).toBe(false);
    expect(isRelevant('https://www.gov.br/saude/pt-br', ['www.gov.br/saude'])).toBe(true);
    expect(isRelevant('https://www.gov.br/saudeanimal', ['www.gov.br/saude'])).toBe(false);
    expect(firstRelevant(['https://a.org.br/', 'https://www.fiocruz.br/x'], ['fiocruz.br'])).toBe(2);
    expect(firstRelevant(['https://a.org.br/'], ['fiocruz.br'])).toBe(0);
  });

  it('summarizes ranks and spots front pages', () => {
    expect(summarize([1, 2, 0, 4])).toEqual({ queries: 4, at1: 0.25, at3: 0.5, mrr: (1 + 0.5 + 0.25) / 4 });
    expect(isFrontPage('https://fiocruz.br/')).toBe(true);
    expect(isFrontPage('https://www.gov.br/pt-br')).toBe(true);
    expect(isFrontPage('https://x.gov.br/noticias/1')).toBe(false);
    expect(isFrontPage('https://x.gov.br/index.php')).toBe(false);
    expect(isFrontPage('https://x.gov.br/?p=1')).toBe(false);
  });
});
