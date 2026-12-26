/**
 * Links out of a page, with the words of each link (its text, or the alt text of an image inside it). Used for the
 * link graph (PageRank) and for the anchor field: what other sites call a page.
 */

import { decodeEntities, normalizeUrl, robotsDirectives } from '@searchbr/crawler';

export interface PageLink {
  url: string;
  text: string;
}

export const MAX_LINKS_PER_PAGE = 1000;
const MAX_TEXT = 160;

const COMMENTS = /<!--[\s\S]*?-->/g;
const RAW = /<(script|style|noscript|template|svg|textarea)\b[\s\S]*?<\/\1\s*>/gi;
const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
const IMG_ALT = /<img\b[^>]*?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
const TAG = /<[^>]*>/g;

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** Links of a page. Nothing when the page says nofollow; links marked rel=nofollow are skipped. */
export function extractLinks(html: string, pageUrl: string, productToken: string): PageLink[] {
  const clean = html.replace(COMMENTS, ' ').replace(RAW, ' ');
  for (const m of clean.matchAll(/<meta\b([^>]*)>/gi)) {
    const name = (attr(m[1]!, 'name') ?? '').toLowerCase();
    if ((name === 'robots' || name === productToken.toLowerCase()) && robotsDirectives(decodeEntities(attr(m[1]!, 'content') ?? ''), productToken).nofollow) return [];
  }
  const baseHref = /<base\b([^>]*)>/i.exec(clean);
  const base = (baseHref && normalizeUrl(decodeEntities(attr(baseHref[1]!, 'href') ?? ''), pageUrl)) || pageUrl;

  const out: PageLink[] = [];
  for (const m of clean.matchAll(ANCHOR)) {
    if (out.length >= MAX_LINKS_PER_PAGE) break;
    const attrs = m[1]!;
    const href = attr(attrs, 'href');
    if (!href) continue;
    if ((attr(attrs, 'rel') ?? '').toLowerCase().split(/\s+/).includes('nofollow')) continue;
    const url = normalizeUrl(decodeEntities(href), base);
    if (!url) continue;
    let text = decodeEntities(m[2]!.replace(IMG_ALT, (_, a: string | undefined, b: string | undefined) => ` ${a ?? b ?? ''} `).replace(TAG, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) text = decodeEntities(attr(attrs, 'title') ?? attr(attrs, 'aria-label') ?? '').trim();
    out.push({ url, text: text.slice(0, MAX_TEXT) });
  }
  return out;
}
