/**
 * The crawl's memory, in one SQLite file (node:sqlite, no dependency). It survives Ctrl-C and the Mac sleeping:
 * starting again picks up where it stopped. Nothing here is ever published.
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type UrlStatus = 'queued' | 'fetched' | 'skipped' | 'failed' | 'robots_denied' | 'noindex' | 'redirect';

export interface QueuedUrl {
  url: string;
  host: string;
  depth: number;
  hops: number;
  tries: number;
}

export interface HostRow {
  host: string;
  robots_txt: string | null;
  robots_status: string | null;
  robots_fetched_at: number | null;
  crawl_delay_ms: number | null;
  next_allowed_at: number;
  pages_fetched: number;
  pages_cap: number;
  queued: number;
  backoffs: number;
  last_status: number | null;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS frontier (
  url TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  depth INTEGER NOT NULL,
  hops INTEGER NOT NULL DEFAULT 0,
  discovered_from TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued','fetched','skipped','failed','robots_denied','noindex','redirect')),
  note TEXT
);
CREATE INDEX IF NOT EXISTS frontier_pick ON frontier (host, status, depth);
CREATE TABLE IF NOT EXISTS hosts (
  host TEXT PRIMARY KEY,
  robots_txt TEXT,
  robots_status TEXT,
  robots_fetched_at INTEGER,
  crawl_delay_ms INTEGER,
  next_allowed_at INTEGER NOT NULL DEFAULT 0,
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  pages_cap INTEGER NOT NULL DEFAULT 2000,
  queued INTEGER NOT NULL DEFAULT 0,
  backoffs INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  domain TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hosts_ready ON hosts (next_allowed_at) WHERE queued > 0;
-- The wait between requests is kept per site (all hosts of one institution share it: ufpr.br and its many
-- subdomains usually run on the same servers). robots.txt stays per host, as RFC 9309 says.
CREATE TABLE IF NOT EXISTS domains (
  domain TEXT PRIMARY KEY,
  next_allowed_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS fetches (
  url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  http_status INTEGER NOT NULL,
  content_type TEXT,
  bytes INTEGER NOT NULL,
  sha256 TEXT,
  warc_file TEXT,
  warc_offset INTEGER,
  warc_length INTEGER
);
CREATE TABLE IF NOT EXISTS links (
  src_url TEXT NOT NULL,
  dst_url TEXT NOT NULL,
  PRIMARY KEY (src_url, dst_url)
) WITHOUT ROWID;
`;

export class Frontier {
  readonly db: DatabaseSync;
  /** Prepared once and reused (a crawl runs these statements millions of times). */
  private readonly statements = new Map<string, StatementSync>();
  readonly pagesCap: number;
  readonly domainOf: (host: string) => string;

  constructor(path: string, options: { pagesCap?: number; domainOf?: (host: string) => string } = {}) {
    this.pagesCap = options.pagesCap ?? 2000;
    this.domainOf = options.domainOf ?? ((host) => host);
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  /** A cached prepared statement. */
  sql(text: string): StatementSync {
    let s = this.statements.get(text);
    if (!s) this.statements.set(text, (s = this.db.prepare(text)));
    return s;
  }

  close(): void {
    this.db.close();
  }

  /** Queue a URL if it was never seen. Returns true when it is new. */
  add(url: string, host: string, depth: number, from: string | null, hops = 0): boolean {
    const domain = this.domainOf(host);
    this.sql('INSERT OR IGNORE INTO domains (domain) VALUES (?)').run(domain);
    this.sql('INSERT OR IGNORE INTO hosts (host, pages_cap, domain) VALUES (?, ?, ?)').run(host, this.pagesCap, domain);
    const result = this.sql("INSERT OR IGNORE INTO frontier (url, host, depth, hops, discovered_from, status) VALUES (?, ?, ?, ?, ?, 'queued')")
      .run(url, host, depth, hops, from);
    if (result.changes > 0) {
      this.sql('UPDATE hosts SET queued = queued + 1 WHERE host = ?').run(host);
      return true;
    }
    return false;
  }

  /**
   * Hosts that may be asked now: their own wait (backoff) and their site's wait are both over. At most one host per
   * site, and none from the sites in `busy` (a request to them is in flight). Longest-waiting sites first.
   */
  readyHosts(now: number, limit: number, busy: ReadonlySet<string>): { host: string; domain: string }[] {
    const rows = this.sql(
        `SELECT h.host, h.domain FROM hosts h JOIN domains d ON d.domain = h.domain
         WHERE h.queued > 0 AND h.pages_fetched < h.pages_cap AND h.next_allowed_at <= ?1 AND d.next_allowed_at <= ?1
         ORDER BY d.next_allowed_at, h.next_allowed_at LIMIT 5000`,
      )
      .all(now) as { host: string; domain: string }[];
    const out: { host: string; domain: string }[] = [];
    const seen = new Set(busy);
    for (const r of rows) {
      if (seen.has(r.domain)) continue;
      seen.add(r.domain);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Earliest time any queued work becomes askable, or null when nothing is queued. */
  nextReadyAt(): number | null {
    const row = this.sql(
        `SELECT MIN(MAX(h.next_allowed_at, d.next_allowed_at)) AS t FROM hosts h JOIN domains d ON d.domain = h.domain
         WHERE h.queued > 0 AND h.pages_fetched < h.pages_cap`,
      )
      .get() as { t: number | null };
    return row.t;
  }

  /** The shallowest queued URL of a host. */
  nextUrl(host: string): QueuedUrl | undefined {
    return this.sql("SELECT url, host, depth, hops, tries FROM frontier WHERE host = ? AND status = 'queued' ORDER BY depth, rowid LIMIT 1")
      .get(host) as QueuedUrl | undefined;
  }

  setStatus(url: string, status: UrlStatus, note?: string): void {
    const row = this.sql('SELECT host, status FROM frontier WHERE url = ?').get(url) as { host: string; status: UrlStatus } | undefined;
    if (!row) return;
    this.sql('UPDATE frontier SET status = ?, note = ? WHERE url = ?').run(status, note ?? null, url);
    if (row.status === 'queued' && status !== 'queued') this.sql('UPDATE hosts SET queued = queued - 1 WHERE host = ?').run(row.host);
  }

  bumpTries(url: string): number {
    this.sql('UPDATE frontier SET tries = tries + 1 WHERE url = ?').run(url);
    return (this.sql('SELECT tries FROM frontier WHERE url = ?').get(url) as { tries: number }).tries;
  }

  host(host: string): HostRow {
    return this.sql('SELECT * FROM hosts WHERE host = ?').get(host) as unknown as HostRow;
  }

  /** Next request to this host, and to every host of its site, not before `at`. */
  setNextAllowed(host: string, at: number): void {
    this.sql('UPDATE hosts SET next_allowed_at = ? WHERE host = ?').run(at, host);
    this.sql('UPDATE domains SET next_allowed_at = MAX(next_allowed_at, ?) WHERE domain = ?').run(at, this.domainOf(host));
  }

  saveRobots(host: string, status: string, body: string, crawlDelayMs: number | null, at: number): void {
    this.sql('UPDATE hosts SET robots_txt = ?, robots_status = ?, crawl_delay_ms = ?, robots_fetched_at = ? WHERE host = ?')
      .run(body, status, crawlDelayMs, at, host);
  }

  recordStatus(host: string, status: number, backoffs: number): void {
    this.sql('UPDATE hosts SET last_status = ?, backoffs = ? WHERE host = ?').run(status, backoffs, host);
  }

  recordFetch(f: { url: string; host: string; at: number; status: number; contentType: string; bytes: number; sha256: string; warcFile: string; warcOffset: number; warcLength: number }): void {
    this.sql('INSERT INTO fetches (url, fetched_at, http_status, content_type, bytes, sha256, warc_file, warc_offset, warc_length) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(f.url, f.at, f.status, f.contentType, f.bytes, f.sha256, f.warcFile, f.warcOffset, f.warcLength);
    this.sql('UPDATE hosts SET pages_fetched = pages_fetched + 1 WHERE host = ?').run(f.host);
  }

  addLinks(src: string, dsts: readonly string[]): void {
    const stmt = this.sql('INSERT OR IGNORE INTO links (src_url, dst_url) VALUES (?, ?)');
    for (const d of dsts) stmt.run(src, d);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  stats(): { byStatus: Record<string, number>; hosts: number; pages: number; bytes: number } {
    const byStatus: Record<string, number> = {};
    for (const r of this.sql('SELECT status, COUNT(*) AS n FROM frontier GROUP BY status').all() as { status: string; n: number }[]) byStatus[r.status] = r.n;
    const hosts = (this.sql('SELECT COUNT(*) AS n FROM hosts WHERE pages_fetched > 0').get() as { n: number }).n;
    const agg = this.sql('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM fetches').get() as { n: number; b: number };
    return { byStatus, hosts, pages: agg.n, bytes: agg.b };
  }
}
