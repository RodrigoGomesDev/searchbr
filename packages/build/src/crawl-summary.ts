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

export function writeCrawlSummary(frontierPaths: string | readonly string[], outDir: string, indexed: ReadonlySet<string>, count = 150): CrawlSummary {
  const all: { url: string; fetched_at: number }[] = [];
  const rows: { url: string; fetched_at: number; bytes: number }[] = [];
  for (const path of typeof frontierPaths === 'string' ? [frontierPaths] : frontierPaths) {
    const db = new DatabaseSync(path, { readOnly: true });
    for (const r of db.prepare('SELECT url, fetched_at FROM fetches').iterate()) all.push(r as unknown as { url: string; fetched_at: number });
    rows.push(...(db.prepare('SELECT url, fetched_at, bytes FROM fetches ORDER BY fetched_at DESC LIMIT ?').all(count * 4) as { url: string; fetched_at: number; bytes: number }[]));
    db.close();
  }
  rows.sort((a, b) => b.fetched_at - a.fetched_at);
  const totals = {
    pages: all.length,
    sites: new Set(all.map((r) => new URL(r.url).hostname)).size,
    last: all.reduce<number | null>((m, r) => (m === null || r.fetched_at > m ? r.fetched_at : m), null),
  };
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
