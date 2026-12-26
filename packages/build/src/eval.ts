/**
 * Ranking check against a small judged query set (eval/queries.tsv). For each query: the rank of the first relevant
 * result (1-10, or none). Summed up as success at 1, success at 3 and MRR at 10, per kind of query.
 */

export interface JudgedQuery {
  query: string;
  kind: 'nav' | 'info';
  relevant: string[];
}

export function parseJudged(tsv: string): JudgedQuery[] {
  const out: JudgedQuery[] = [];
  for (const line of tsv.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [query, kind, relevant] = line.split('\t');
    if (!query || (kind !== 'nav' && kind !== 'info') || !relevant) throw new Error(`eval: bad line: ${line}`);
    out.push({ query, kind, relevant: relevant.split(',').map((s) => s.trim()).filter(Boolean) });
  }
  return out;
}

/** "x.gov.br" matches x.gov.br and any subdomain; "host/path" also needs the path to start with /path. */
export function isRelevant(url: string, relevant: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return relevant.some((r) => {
    const slash = r.indexOf('/');
    const host = slash < 0 ? r : r.slice(0, slash);
    const path = slash < 0 ? '' : r.slice(slash);
    const hostOk = u.hostname === host || u.hostname.endsWith(`.${host}`);
    return hostOk && (path === '' || u.pathname === path || u.pathname.startsWith(`${path}/`));
  });
}

/** 1-based rank of the first relevant url, or 0 when none is relevant. */
export function firstRelevant(urls: readonly string[], relevant: readonly string[]): number {
  const i = urls.findIndex((u) => isRelevant(u, relevant));
  return i < 0 ? 0 : i + 1;
}

export interface Summary {
  queries: number;
  at1: number;
  at3: number;
  mrr: number;
}

export function summarize(ranks: readonly number[]): Summary {
  const n = ranks.length;
  if (n === 0) return { queries: 0, at1: 0, at3: 0, mrr: 0 };
  return {
    queries: n,
    at1: ranks.filter((r) => r === 1).length / n,
    at3: ranks.filter((r) => r >= 1 && r <= 3).length / n,
    mrr: ranks.reduce((sum, r) => sum + (r > 0 ? 1 / r : 0), 0) / n,
  };
}

/** A site's front page: no path, or one short segment ("/", "/pt-br", "/portal"). */
export function isFrontPage(url: string): boolean {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    return u.search === '' && (parts.length === 0 || (parts.length === 1 && parts[0]!.length <= 12 && !parts[0]!.includes('.')));
  } catch {
    return false;
  }
}
