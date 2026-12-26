/**
 * robots.txt as defined by RFC 9309 (Robots Exclusion Protocol), written from the RFC, no library.
 *
 * - Groups: one or more user-agent lines followed by rules. Groups that name the same agent are merged.
 * - Our group: the one whose user-agent equals our product token (case-insensitive); else the "*" group; else none,
 *   which allows everything.
 * - Rules: the longest matching path wins; on a tie between allow and disallow, allow wins. "*" matches any run of
 *   characters, "$" at the end anchors to the end of the path. An empty disallow matches nothing.
 * - "/robots.txt" itself is always allowed.
 * - Paths are compared after percent-encoding normalization (section 2.2.2): non-ASCII characters are encoded as
 *   UTF-8, %XX of unreserved characters is decoded, other %XX escapes are upper-cased.
 * - Only the first 500 KiB are parsed (the RFC minimum a crawler must read).
 * Non-standard but common: crawl-delay (seconds) is read per group; sitemap lines are collected.
 */

export const MAX_ROBOTS_BYTES = 500 * 1024;

export interface Rule {
  allow: boolean;
  /** Normalized pattern, as written after the colon. */
  pattern: string;
}

export interface Group {
  agents: string[];
  rules: Rule[];
  crawlDelaySeconds?: number;
}

export interface Robots {
  groups: Group[];
  sitemaps: string[];
}

/** What applies to one crawler, after picking its group. */
export interface RobotsPolicy {
  /** "allow-all" when the file is missing (4xx), "disallow-all" when it could not be read (5xx, network). */
  kind: 'rules' | 'allow-all' | 'disallow-all';
  rules: Rule[];
  crawlDelaySeconds?: number;
}

const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** RFC 9309 2.2.2 normalization, applied to both the patterns and the paths being checked. */
export function normalizePath(path: string): string {
  let out = '';
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;
    if (ch === '%' && /^[0-9A-Fa-f]{2}$/.test(path.slice(i + 1, i + 3))) {
      const hex = path.slice(i + 1, i + 3).toUpperCase();
      const decoded = String.fromCharCode(parseInt(hex, 16));
      out += UNRESERVED.test(decoded) ? decoded : `%${hex}`;
      i += 2;
    } else if (ch.charCodeAt(0) > 0x7e || ch.charCodeAt(0) < 0x21) {
      // Non-ASCII (including surrogate pairs) and control/space characters are percent-encoded as UTF-8.
      const cp = path.codePointAt(i)!;
      const char = String.fromCodePoint(cp);
      for (const byte of new TextEncoder().encode(char)) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      i += char.length - 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/** The user-agent value we compare: "FooBot/1.2 (+http://x)" -> "foobot". */
function agentToken(value: string): string {
  return value.trim().split(/[\s/]/, 1)[0]!.toLowerCase();
}

export function parseRobots(text: string): Robots {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_ROBOTS_BYTES) text = new TextDecoder().decode(bytes.subarray(0, MAX_ROBOTS_BYTES));
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(agentToken(value));
      lastWasAgent = true;
      continue;
    }
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue; // sitemap lines do not end a run of user-agent lines
    }
    lastWasAgent = false;
    if (!current) continue; // rules before any user-agent line belong to no group
    if (key === 'allow' || key === 'disallow') {
      if (value === '') continue; // an empty rule matches nothing
      current.rules.push({ allow: key === 'allow', pattern: normalizePath(value) });
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelaySeconds = seconds;
    }
  }
  return { groups, sitemaps };
}

/** Pick (and merge) the groups for our product token, falling back to "*". */
export function policyFor(robots: Robots, productToken: string): RobotsPolicy {
  const token = productToken.toLowerCase();
  let chosen = robots.groups.filter((g) => g.agents.includes(token));
  if (chosen.length === 0) chosen = robots.groups.filter((g) => g.agents.includes('*'));
  const delays = chosen.map((g) => g.crawlDelaySeconds).filter((d): d is number => d !== undefined);
  const policy: RobotsPolicy = { kind: 'rules', rules: chosen.flatMap((g) => g.rules) };
  if (delays.length > 0) policy.crawlDelaySeconds = Math.max(...delays);
  return policy;
}

/**
 * RFC 9309 2.3.1: a 4xx ("unavailable") means no restrictions; a 5xx or a network failure ("unreachable") means
 * assume everything is disallowed. Redirects are followed by the fetcher before this is called.
 */
export function policyFromResponse(status: number | 'network-error', body: string, productToken: string): RobotsPolicy {
  if (status === 'network-error' || status >= 500) return { kind: 'disallow-all', rules: [] };
  if (status >= 400) return { kind: 'allow-all', rules: [] };
  return policyFor(parseRobots(body), productToken);
}

/** Does the pattern match the start of the path ("*" any run, trailing "$" = end of path)? */
export function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  // The first part must be a prefix; each later part is found greedily left to right (earliest match is safest
  // for the following parts). If anchored, the last part must end the path.
  const first = parts[0]!;
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const isLast = i === parts.length - 1;
    if (isLast && anchored) {
      return path.length - part.length >= pos && path.endsWith(part);
    }
    const found = path.indexOf(part, pos);
    if (found < 0) return false;
    pos = found + part.length;
  }
  return anchored ? pos === path.length : true;
}

/**
 * Is this URL path (path plus "?query", no fragment) allowed? Pass the raw path from the URL; it is normalized here.
 */
export function isAllowed(policy: RobotsPolicy, pathAndQuery: string): boolean {
  const path = normalizePath(pathAndQuery || '/');
  if (path === '/robots.txt') return true;
  if (policy.kind === 'allow-all') return true;
  if (policy.kind === 'disallow-all') return false;
  let best: Rule | null = null;
  for (const rule of policy.rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}
