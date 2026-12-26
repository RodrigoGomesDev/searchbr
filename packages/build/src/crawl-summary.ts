/**
 * crawl.json: what the home screen shows behind the glass. The last pages the robot read (address and time only)
 * and the crawl's totals. Only pages that made it into the index are listed.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface CrawlSummary {
  finishedAt: string | null;
  pagesFetched: number;
  sitesFetched: number;
  recent: { url: string; at: string; bytes: number }[];
}

export function writeCrawlSummary(frontierPath: string, outDir: string, indexed: ReadonlySet<string>, count = 150): CrawlSummary {
  const db = new DatabaseSync(frontierPath, { readOnly: true });
  const all = db.prepare('SELECT url, fetched_at FROM fetches').all() as { url: string; fetched_at: number }[];
  const totals = {
    pages: all.length,
    sites: new Set(all.map((r) => new URL(r.url).hostname)).size,
    last: all.reduce<number | null>((m, r) => (m === null || r.fetched_at > m ? r.fetched_at : m), null),
  };
  const rows = db.prepare('SELECT url, fetched_at, bytes FROM fetches ORDER BY fetched_at DESC LIMIT ?').all(count * 4) as { url: string; fetched_at: number; bytes: number }[];
  db.close();
  const recent = rows
    .filter((r) => indexed.has(r.url))
    .slice(0, count)
    .map((r) => ({ url: r.url, at: new Date(r.fetched_at).toISOString(), bytes: r.bytes }));
  const summary: CrawlSummary = {
    finishedAt: totals.last ? new Date(totals.last).toISOString() : null,
    pagesFetched: totals.pages,
    sitesFetched: totals.sites,
    recent,
  };
  writeFileSync(join(outDir, 'crawl.json'), `${JSON.stringify(summary)}\n`);
  return summary;
}
