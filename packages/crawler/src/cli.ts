#!/usr/bin/env node
/**
 * searchbr-crawl crawl --seeds seeds/br.txt --budget 5000 [--data ~/.cache/searchbr] [--hosts 64]
 * searchbr-crawl stats [--data ~/.cache/searchbr]
 * searchbr-crawl crawl --world seeds/world.txt --data ~/.cache/searchbr-world --budget 150000 [--host-cap 800]
 *
 * Ctrl-C stops cleanly: requests in flight finish, the frontier is saved, and the next run continues from there.
 */

import { readFileSync, statfsSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { makeAllowlist, siteOf } from './allowlist.ts';
import { Crawler, type CrawlEvent } from './crawler.ts';
import { Frontier } from './frontier.ts';
import { worthReading } from './url.ts';
import { WarcWriter } from './warc.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    seeds: { type: 'string' },
    blocked: { type: 'string' },
    budget: { type: 'string', default: '1000' },
    data: { type: 'string', default: join(homedir(), '.cache', 'searchbr') },
    hosts: { type: 'string', default: '64' },
    'min-free-gb': { type: 'string', default: '15' },
    world: { type: 'string' },
    'host-cap': { type: 'string', default: '2000' },
  },
});

const readList = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);

const dataDir = resolve(values.data);
const frontier = new Frontier(join(dataDir, 'frontier.sqlite'), { domainOf: (host) => siteOf(host), pagesCap: Number(values['host-cap']) });
const command = positionals[0] ?? 'crawl';

function fmtBytes(n: number): string {
  return n > 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n > 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`;
}

if (command === 'stats') {
  const s = frontier.stats();
  console.log(JSON.stringify({ ...s, bytesHuman: fmtBytes(s.bytes), avgPage: s.pages ? fmtBytes(s.bytes / s.pages) : null }, null, 2));
  frontier.close();
} else if (command === 'crawl') {
  const blockedPath = values.blocked ?? 'seeds/blocked.txt';
  const blocked = existsSync(blockedPath) ? readList(blockedPath) : [];
  // A world crawl stays on the hand-picked hosts of its list.
  const world = values.world ? readList(values.world) : null;
  const isHostAllowed = makeAllowlist(world ? { blocked, curated: world.map((u) => new URL(u).hostname), publicBr: false } : { blocked });
  const controller = new AbortController();
  let interrupts = 0;
  process.on('SIGINT', () => {
    interrupts++;
    if (interrupts > 1) process.exit(130);
    console.log('\nstopping: finishing requests in flight (Ctrl-C again to quit now)');
    controller.abort();
  });
  process.on('SIGTERM', () => controller.abort());

  const counts = { page: 0, denied: 0, skipped: 0, redirect: 0, error: 0, backoff: 0, robots: 0, bytes: 0 };
  const started = Date.now();
  const crawler = new Crawler({
    frontier,
    warc: new WarcWriter(join(dataDir, 'warc')),
    isHostAllowed,
    ...(world ? { wantsUrl: worthReading } : {}),
    budget: Number(values.budget),
    maxParallelHosts: Number(values.hosts),
    minFreeBytes: Number(values['min-free-gb']) * 1024 ** 3,
    freeBytes: () => {
      const s = statfsSync(dataDir);
      return s.bavail * s.bsize;
    },
    signal: controller.signal,
    onEvent: (e: CrawlEvent) => {
      if (e.type === 'stop') return;
      counts[e.type]++;
      if (e.type === 'page') counts.bytes += e.bytes;
      if (e.type === 'backoff') console.log(`backoff ${e.host} (${e.status}) for ${Math.round(e.untilMs / 1000)} s`);
    },
  });
  const seeds = world ?? (values.seeds ? readList(values.seeds) : null);
  if (seeds) console.log(`seeded ${crawler.seed(seeds)} new URLs`);

  const report = () => {
    const minutes = (Date.now() - started) / 60000;
    const perHour = minutes > 0 ? Math.round((counts.page / minutes) * 60) : 0;
    console.log(
      `${new Date().toISOString().slice(11, 19)} pages ${counts.page} (${perHour}/h, avg ${counts.page ? fmtBytes(counts.bytes / counts.page) : '-'}) · robots ${counts.robots} · denied ${counts.denied} · skipped ${counts.skipped} · redirects ${counts.redirect} · errors ${counts.error} · backoffs ${counts.backoff} · memory ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)} MB`,
    );
  };
  const timer = setInterval(report, Number(process.env.SEARCHBR_REPORT_MS ?? 30_000));
  const result = await crawler.run();
  clearInterval(timer);
  report();
  const s = frontier.stats();
  console.log(`stopped: ${result.reason}. Total stored ${s.pages} pages from ${s.hosts} sites, ${fmtBytes(s.bytes)} raw. Queued: ${s.byStatus.queued ?? 0}.`);
  if (result.reason === 'disk') console.log(`free disk under ${values['min-free-gb']} GB: stopped to leave room (KIEV checkpoints).`);
  frontier.close();
} else {
  console.error(`unknown command: ${command}`);
  process.exit(2);
}
