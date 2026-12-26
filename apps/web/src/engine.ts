/**
 * The browser side of the engine: index files fetched by HTTP Range requests from the same place the page came
 * from (GitHub Pages, the Mac app, or the dev server). No search server anywhere.
 */

import { SearchIndex, type IndexFile, type RangeSource } from '@searchbr/core';

export class HttpRangeSource implements RangeSource {
  private readonly base: URL;
  /** Set when a server answered a range request with the whole file (then we cut it ourselves). */
  rangesIgnored = false;
  private readonly whole = new Map<string, Promise<Uint8Array>>();

  constructor(base: URL) {
    this.base = base;
  }

  async read(file: IndexFile, offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const response = await fetch(new URL(file, this.base), { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    if (response.status === 206) return new Uint8Array(await response.arrayBuffer());
    if (response.ok) {
      // A server that ignores Range sends everything. Still correct, just not cheap: remember it and say so.
      this.rangesIgnored = true;
      const all = new Uint8Array(await response.arrayBuffer());
      return all.slice(offset, offset + length);
    }
    throw new Error(`${file}: HTTP ${response.status}`);
  }

  readAll(file: IndexFile | 'manifest.json'): Promise<Uint8Array> {
    let p = this.whole.get(file);
    if (!p) {
      p = fetch(new URL(file, this.base)).then(async (r) => {
        if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
      });
      this.whole.set(file, p);
    }
    return p;
  }
}

export interface CrawlSummary {
  finishedAt: string | null;
  pagesFetched: number;
  sitesFetched: number;
  recent: { url: string; at: string; bytes: number }[];
}

const base = new URL('idx/', document.baseURI);
export const source = new HttpRangeSource(base);
let opening: Promise<SearchIndex> | null = null;

export function openIndex(): Promise<SearchIndex> {
  opening ??= SearchIndex.open(source);
  return opening;
}

export async function loadCrawl(): Promise<CrawlSummary | null> {
  try {
    const r = await fetch(new URL('crawl.json', base));
    return r.ok ? ((await r.json()) as CrawlSummary) : null;
  } catch {
    return null;
  }
}
