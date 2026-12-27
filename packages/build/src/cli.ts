#!/usr/bin/env node
/**
 * searchbr-build build [--data ~/.cache/searchbr] [--out dist/idx] [--limit N] [--anchor 2] [--same-site 1]
 * searchbr-build build --data ~/.cache/searchbr --data ~/.cache/searchbr-world --world seeds/world.txt --out dist/idx-world
 * searchbr-build query "vestibular unicamp" [--idx dist/idx] [--explain] [--links 0.3]
 * searchbr-build eval [--idx dist/idx] [--queries eval/queries.tsv] [--verbose] [--links 0.3]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BM25, SearchIndex } from '@searchbr/core';
import { readIntros } from '@searchbr/crawler';
import { crawledPages, readRedirects, type InputStats } from './crawl-input.ts';
import { writeCrawlSummary } from './crawl-summary.ts';
import { firstRelevant, isFrontPage, isRelevant, parseJudged, summarize } from './eval.ts';
import { FileSource } from './files.ts';
import { IndexBuilder } from './indexer.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', multiple: true, default: [join(homedir(), '.cache', 'searchbr')] },
    world: { type: 'string' },
    out: { type: 'string', default: 'dist/idx' },
    idx: { type: 'string', default: 'dist/idx' },
    limit: { type: 'string' },
    blocked: { type: 'string', default: 'seeds/blocked.txt' },
    explain: { type: 'boolean', default: false },
    queries: { type: 'string', default: 'eval/queries.tsv' },
    links: { type: 'string' },
    anchor: { type: 'string' },
    'same-site': { type: 'string' },
    verbose: { type: 'boolean', default: false },
  },
});

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const command = positionals[0];

if (command === 'build') {
  const started = Date.now();
  const readList = (path: string) => readFileSync(path, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  const blocked = existsSync(values.blocked) ? readList(values.blocked) : [];
  const curated = values.world ? readList(values.world).map((u) => new URL(u).hostname) : [];
  const dirs = values.data.map((d) => resolve(d));
  const bm25 = values.anchor !== undefined ? { ...DEFAULT_BM25, boosts: { ...DEFAULT_BM25.boosts, anchor: Number(values.anchor) } } : DEFAULT_BM25;
  const builder = new IndexBuilder({ bm25, ...(values['same-site'] !== undefined ? { sameSiteWeight: Number(values['same-site']) } : {}) });
  const indexed = new Set<string>();
  const frontiers = dirs.map((d) => join(d, 'frontier.sqlite')).filter((f) => existsSync(f));
  const pages = crawledPages(frontiers, { blocked, curated, ...(values.limit ? { limit: Number(values.limit) } : {}) });
  let step = pages.next();
  while (!step.done) {
    const doc = builder.add(step.value.url, step.value.text, step.value.links);
    if (doc >= 0) indexed.add(step.value.url);
    if (doc >= 0 && builder.size % 2000 === 0) console.log(`${builder.size} pages read (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    step = pages.next();
  }
  const input: InputStats = step.value;
  // Encyclopedia intros (packages/crawler/src/wikipedia.ts), in address order like the crawled pages.
  const intros = dirs
    .flatMap((dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => /^wikipedia-[a-z]+\.jsonl$/.test(f)).map((f) => join(dir, f)) : []))
    .flatMap((file) => readIntros(file))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  let fromIntros = 0;
  for (const intro of intros) {
    if (indexed.has(intro.url)) continue;
    if (builder.add(intro.url, { title: intro.title, headings: '', body: intro.text }) < 0) continue;
    indexed.add(intro.url);
    fromIntros++;
  }
  if (fromIntros) console.log(`${fromIntros} encyclopedia intros added`);
  const stats = builder.write(resolve(values.out), readRedirects(frontiers));
  const crawl = writeCrawlSummary(frontiers, resolve(values.out), indexed);
  console.log(
    `input: ${input.stored} stored, ${input.duplicates} duplicates, ${input.outOfAllowlist} out of the allowlist, ${input.empty} empty`,
  );
  console.log(`index: ${stats.docs} pages from ${stats.sites} sites, ${stats.terms} words, ${stats.postings} postings (${stats.skippedForPII} left out: personal data in the address)`);
  console.log(
    `links: ${stats.links.edges} between indexed pages, ${stats.links.crossSite} of them from another site; ${stats.links.pagesLinked} pages linked from another site; ${stats.links.anchorWords} anchor words; PageRank in ${stats.links.rounds} rounds`,
  );
  for (const [file, bytes] of Object.entries(stats.bytes)) console.log(`  ${file.padEnd(10)} ${mb(bytes)}`);
  console.log(`crawl.json: ${crawl.recent.length} recent pages, ${crawl.pagesFetched} fetched from ${crawl.sitesFetched} sites`);
  console.log(`  per page   ${kb(stats.bytesPerDoc)}   (built in ${((Date.now() - started) / 1000).toFixed(0)} s)`);
} else if (command === 'query') {
  const query = positionals.slice(1).join(' ');
  const index = await SearchIndex.open(new FileSource(resolve(values.idx)));
  const out = await index.search(query, values.links !== undefined ? { links: Number(values.links) } : {});
  console.log(`"${query}" -> words ${out.terms.join(', ')}${out.missing.length ? ` (not in index: ${out.missing.join(', ')})` : ''}`);
  console.log(`${out.matched} pages matched; read ${kb(out.bytes)} in ${out.reads.length} reads\n`);
  out.results.forEach((r, i) => {
    console.log(`${String(i + 1).padStart(2)}. ${r.title}\n    ${r.url}\n    ${r.snippet}`);
    console.log(`    score ${r.score.toFixed(2)} = words ${r.words.toFixed(2)} + links ${r.links.toFixed(2)} (link rank ${r.linkRank.toFixed(2)}; linked from ${r.linkingPages} pages on ${r.linkingSites} other sites)`);
    if (values.explain) {
      for (const t of r.why) {
        const fields = t.fields.map((f) => `${f.field} x${f.tf} (${f.length} words, avg ${f.average.toFixed(0)}) +${f.score.toFixed(2)}`).join('; ');
        console.log(`      "${t.term}" in ${t.df} pages, idf ${t.idf.toFixed(2)}: ${fields}`);
      }
    }
  });
  if (values.explain) {
    console.log('\nreads:');
    for (const r of out.reads) console.log(`  ${r.file.padEnd(10)} bytes ${r.offset}-${r.offset + r.length - 1} (${r.length}) ${r.why}`);
  }
} else if (command === 'eval') {
  const index = await SearchIndex.open(new FileSource(resolve(values.idx)));
  const judged = parseJudged(readFileSync(values.queries, 'utf8'));
  const ranks: Record<string, number[]> = { nav: [], info: [], all: [] };
  let frontFirst = 0;
  for (const j of judged) {
    const out = await index.search(j.query, values.links !== undefined ? { links: Number(values.links) } : {});
    const rank = firstRelevant(out.results.map((r) => r.url), j.relevant);
    const top = out.results[0]?.url ?? '';
    if (j.kind === 'nav' && isRelevant(top, j.relevant) && isFrontPage(top)) frontFirst++;
    ranks[j.kind]!.push(rank);
    ranks.all!.push(rank);
    if (values.verbose) console.log(`${String(rank || '-').padStart(3)}  ${j.kind.padEnd(4)} ${j.query.padEnd(40)} ${out.results[0]?.url ?? ''}`);
  }
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`.padStart(5);
  console.log('kind  queries  first right  right in top 3   MRR@10');
  for (const [kind, list] of Object.entries(ranks)) {
    const s = summarize(list);
    console.log(`${kind.padEnd(5)} ${String(s.queries).padStart(7)}  ${pct(s.at1).padStart(11)}  ${pct(s.at3).padStart(14)}  ${s.mrr.toFixed(3).padStart(7)}`);
  }
  console.log(`nav queries whose first result is the site's front page: ${frontFirst} of ${ranks.nav!.length}`);
} else {
  console.error('usage: build | query "words" | eval');
  process.exit(2);
}
