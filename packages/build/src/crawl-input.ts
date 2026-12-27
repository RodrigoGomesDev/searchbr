/** Pages from a crawl (frontier.sqlite + WARC files), in URL order, decoded and turned into text. */

import { DatabaseSync } from 'node:sqlite';
import { PRODUCT_TOKEN, decodeHtml, makeAllowlist, readWarcRecord } from '@searchbr/crawler';
import { extractLinks, type PageLink } from './links.ts';
import { htmlToText, type PageText } from './text.ts';

export interface CrawledPage {
  url: string;
  text: PageText;
  links: PageLink[];
}

const all = (paths: string | readonly string[]) => (typeof paths === 'string' ? [paths] : paths);

/** URL -> where it redirected, as recorded by the crawler. */
export function readRedirects(frontierPaths: string | readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const path of all(frontierPaths)) {
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT url, note FROM frontier WHERE status = 'redirect' AND note IS NOT NULL").all() as { url: string; note: string }[];
    db.close();
    for (const r of rows) out.set(r.url, r.note);
  }
  return out;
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

interface FetchRow {
  url: string;
  sha256: string;
  warc_file: string;
  warc_offset: number;
  warc_length: number;
}

export function* crawledPages(
  frontierPaths: string | readonly string[],
  options: { limit?: number; blocked?: readonly string[]; curated?: readonly string[] } = {},
): Generator<CrawledPage, InputStats> {
  const rows: FetchRow[] = [];
  for (const path of all(frontierPaths)) {
    const db = new DatabaseSync(path, { readOnly: true });
    for (const row of db.prepare('SELECT url, sha256, warc_file, warc_offset, warc_length FROM fetches WHERE http_status = 200').iterate()) rows.push(row as unknown as FetchRow);
    db.close();
  }
  rows.sort((a, b) => (urlKey(a.url) < urlKey(b.url) ? -1 : urlKey(a.url) > urlKey(b.url) ? 1 : 0));

  const allowed = makeAllowlist({ blocked: options.blocked ?? [], curated: options.curated ?? [] });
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
    const html = decodeHtml(record.body, contentType);
    const text = htmlToText(html);
    if (text.body.length + text.title.length < 80) {
      stats.empty++;
      continue;
    }
    yielded++;
    yield { url: row.url, text, links: extractLinks(html, row.url, PRODUCT_TOKEN) };
  }
  return stats;
}
