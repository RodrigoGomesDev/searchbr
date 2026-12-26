/**
 * A small HTML tag scanner: enough to find links, <base>, canonical, robots meta and the charset, without a DOM.
 * It walks the text once, skips comments and the insides of <script>, <style>, <template> and <textarea>, and
 * reads attributes with or without quotes. It does not build a tree; text extraction comes later, in the build step.
 */

export interface Tag {
  name: string;
  attrs: Map<string, string>;
}

const RAW_TEXT = new Set(['script', 'style', 'template', 'textarea', 'noscript', 'xmp']);

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

function parseAttrs(source: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of source.matchAll(re)) {
    const key = m[1]!.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

/** Yields every start tag, in order. End tags, comments and doctype are skipped. */
export function* scanTags(html: string): Generator<Tag> {
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const next = html[lt + 1];
    if (next === '!' || next === '?' || next === '/') {
      const end = html.indexOf('>', lt + 1);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(lt + 1, lt + 40));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    // Find the closing ">" outside quotes.
    let j = lt + 1 + nameMatch[0].length;
    let quote: string | null = null;
    for (; j < html.length; j++) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    const name = nameMatch[0].toLowerCase();
    yield { name, attrs: parseAttrs(html.slice(lt + 1 + nameMatch[0].length, j)) };
    i = j + 1;
    if (RAW_TEXT.has(name)) {
      const closer = new RegExp(`</${name}`, 'gi');
      closer.lastIndex = i;
      const close = closer.exec(html);
      i = close ? close.index : html.length;
    }
  }
}

export interface PageMeta {
  links: string[];
  base?: string;
  canonical?: string;
  noindex: boolean;
  nofollow: boolean;
}

/** Robots directives from a meta tag or an X-Robots-Tag header that applies to us (no agent prefix, or ours). */
export function robotsDirectives(value: string, productToken: string): { noindex: boolean; nofollow: boolean } {
  let noindex = false;
  let nofollow = false;
  for (const part of value.toLowerCase().split(',')) {
    let directive = part.trim();
    const colon = directive.indexOf(':');
    if (colon > 0 && !['unavailable_after', 'max-snippet', 'max-image-preview', 'max-video-preview'].includes(directive.slice(0, colon).trim())) {
      if (directive.slice(0, colon).trim() !== productToken.toLowerCase()) continue;
      directive = directive.slice(colon + 1).trim();
    }
    if (directive === 'noindex' || directive === 'none') noindex = true;
    if (directive === 'nofollow' || directive === 'none') nofollow = true;
  }
  return { noindex, nofollow };
}

export function extractPageMeta(html: string, productToken: string): PageMeta {
  const meta: PageMeta = { links: [], noindex: false, nofollow: false };
  for (const tag of scanTags(html)) {
    if (tag.name === 'a' || tag.name === 'area') {
      const href = tag.attrs.get('href');
      const rel = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      if (href && !rel.includes('nofollow')) meta.links.push(href);
    } else if (tag.name === 'base' && meta.base === undefined) {
      const href = tag.attrs.get('href');
      if (href) meta.base = href;
    } else if (tag.name === 'link' && meta.canonical === undefined) {
      const rel = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      const href = tag.attrs.get('href');
      if (rel.includes('canonical') && href) meta.canonical = href;
    } else if (tag.name === 'meta') {
      const name = (tag.attrs.get('name') ?? '').toLowerCase();
      if (name === 'robots' || name === productToken.toLowerCase()) {
        const d = robotsDirectives(tag.attrs.get('content') ?? '', productToken);
        meta.noindex ||= d.noindex;
        meta.nofollow ||= d.nofollow;
      }
    }
  }
  return meta;
}

/** Charset from <meta charset> or <meta http-equiv="content-type">, looking only at the first 2 KB like browsers. */
export function sniffCharset(head: string): string | undefined {
  for (const tag of scanTags(head.slice(0, 2048))) {
    if (tag.name !== 'meta') continue;
    const direct = tag.attrs.get('charset');
    if (direct) return direct.trim().toLowerCase();
    if ((tag.attrs.get('http-equiv') ?? '').toLowerCase() === 'content-type') {
      const m = /charset=([^\s;]+)/i.exec(tag.attrs.get('content') ?? '');
      if (m) return m[1]!.toLowerCase();
    }
  }
  return undefined;
}
