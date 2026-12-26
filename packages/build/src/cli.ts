#!/usr/bin/env node
/**
 * searchbr-build build [--data ~/.cache/searchbr] [--out dist/idx] [--limit N]
 * searchbr-build query "vestibular unicamp" [--idx dist/idx] [--explain]
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SearchIndex } from '@searchbr/core';
import { crawledPages, type InputStats } from './crawl-input.ts';
import { writeCrawlSummary } from './crawl-summary.ts';
import { FileSource } from './files.ts';
import { IndexBuilder } from './indexer.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: join(homedir(), '.cache', 'searchbr') },
    out: { type: 'string', default: 'dist/idx' },
    idx: { type: 'string', default: 'dist/idx' },
    limit: { type: 'string' },
    blocked: { type: 'string', default: 'seeds/blocked.txt' },
    explain: { type: 'boolean', default: false },
  },
});

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const command = positionals[0];

if (command === 'build') {
  const started = Date.now();
  const blocked = existsSync(values.blocked)
    ? readFileSync(values.blocked, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
    : [];
  const builder = new IndexBuilder();
  const indexed = new Set<string>();
  const frontierPath = join(resolve(values.data), 'frontier.sqlite');
  const pages = crawledPages(frontierPath, { blocked, ...(values.limit ? { limit: Number(values.limit) } : {}) });
  let step = pages.next();
  while (!step.done) {
    const doc = builder.add(step.value.url, step.value.text);
    if (doc >= 0) indexed.add(step.value.url);
    if (doc >= 0 && builder.size % 2000 === 0) console.log(`${builder.size} pages read (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    step = pages.next();
  }
  const input: InputStats = step.value;
  const stats = builder.write(resolve(values.out));
  const crawl = writeCrawlSummary(frontierPath, resolve(values.out), indexed);
  console.log(
    `input: ${input.stored} stored, ${input.duplicates} duplicates, ${input.outOfAllowlist} out of the allowlist, ${input.empty} empty`,
  );
  console.log(`index: ${stats.docs} pages from ${stats.sites} sites, ${stats.terms} words, ${stats.postings} postings (${stats.skippedForPII} left out: personal data in the address)`);
  for (const [file, bytes] of Object.entries(stats.bytes)) console.log(`  ${file.padEnd(10)} ${mb(bytes)}`);
  console.log(`crawl.json: ${crawl.recent.length} recent pages, ${crawl.pagesFetched} fetched from ${crawl.sitesFetched} sites`);
  console.log(`  per page   ${kb(stats.bytesPerDoc)}   (built in ${((Date.now() - started) / 1000).toFixed(0)} s)`);
} else if (command === 'query') {
  const query = positionals.slice(1).join(' ');
  const index = await SearchIndex.open(new FileSource(resolve(values.idx)));
  const out = await index.search(query);
  console.log(`"${query}" -> words ${out.terms.join(', ')}${out.missing.length ? ` (not in index: ${out.missing.join(', ')})` : ''}`);
  console.log(`${out.matched} pages matched; read ${kb(out.bytes)} in ${out.reads.length} reads\n`);
  out.results.forEach((r, i) => {
    console.log(`${String(i + 1).padStart(2)}. ${r.title}\n    ${r.url}\n    ${r.snippet}\n    score ${r.score.toFixed(2)}`);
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
} else {
  console.error('usage: build | query "words"');
  process.exit(2);
}
