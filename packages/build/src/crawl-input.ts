/** Pages from a crawl (frontier.sqlite + WARC files), in URL order, decoded and turned into text. */

import { DatabaseSync } from 'node:sqlite';
import { decodeHtml, makeAllowlist, readWarcRecord } from '@searchbr/crawler';
import { htmlToText, type PageText } from './text.ts';

export interface CrawledPage {
  url: string;
  text: PageText;
}

export interface InputStats {
  stored: number;
  duplicates: number;
  outOfAllowlist: number;
  empty: number;
}

/** Host first, then path: pages of one site sit together. */
function urlKey(url: string): string {
  const u = new URL(url);
  return `${u.hostname}\u0000${u.pathname}${u.search}\u0000${u.protocol}`;
}

export function* crawledPages(frontierPath: string, options: { limit?: number; blocked?: readonly string[] } = {}): Generator<CrawledPage, InputStats> {
  const db = new DatabaseSync(frontierPath, { readOnly: true });
  const rows = db
    .prepare('SELECT url, sha256, warc_file, warc_offset, warc_length FROM fetches WHERE http_status = 200')
    .all() as { url: string; sha256: string; warc_file: string; warc_offset: number; warc_length: number }[];
  db.close();
  rows.sort((a, b) => (urlKey(a.url) < urlKey(b.url) ? -1 : urlKey(a.url) > urlKey(b.url) ? 1 : 0));

  const allowed = makeAllowlist({ blocked: options.blocked ?? [] });
  const seen = new Set<string>();
  const seenUrl = new Set<string>();
  const stats: InputStats = { stored: rows.length, duplicates: 0, outOfAllowlist: 0, empty: 0 };
  let yielded = 0;
  for (const row of rows) {
    if (options.limit !== undefined && yielded >= options.limit) break;
    if (seen.has(row.sha256) || seenUrl.has(row.url)) {
      stats.duplicates++;
      continue;
    }
    seen.add(row.sha256);
    seenUrl.add(row.url);
    if (!allowed(new URL(row.url).hostname)) {
      stats.outOfAllowlist++;
      continue;
    }
    const record = readWarcRecord(row.warc_file, row.warc_offset, row.warc_length);
    const contentType = /^content-type: (.*)$/im.exec(record.http)?.[1] ?? 'text/html';
    const text = htmlToText(decodeHtml(record.body, contentType));
    if (text.body.length + text.title.length < 80) {
      stats.empty++;
      continue;
    }
    yielded++;
    yield { url: row.url, text };
  }
  return stats;
}
