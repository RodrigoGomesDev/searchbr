/**
 * The link graph between indexed pages, built while pages are added, and what comes out of it:
 * - a link rank per page (PageRank by power iteration, log-scaled to one byte);
 * - the anchor field: the words other sites use in links to a page, counted once per linking site;
 * - per page, how many other sites and pages link to it (shown in "Why here?").
 */

import { STOPWORDS, tokenize } from '@searchbr/core';
import { siteOf } from '@searchbr/crawler';
import type { PageLink } from './links.ts';
import { own } from './own.ts';

/** Words that say nothing about the page they point to. */
export const ANCHOR_NOISE = new Set([
  'aqui', 'clique', 'acesse', 'acessar', 'saiba', 'mais', 'leia', 'veja', 'ver', 'confira', 'link', 'links', 'site',
  'pagina', 'portal', 'www', 'http', 'https', 'br', 'com', 'org', 'gov', 'edu', 'html', 'php', 'index', 'home',
  'inicio', 'click', 'here', 'more', 'read',
]);

export interface PageRankOptions {
  damping: number;
  /** Stop when the L1 change between two rounds is under this. */
  tolerance: number;
  maxRounds: number;
}

export const DEFAULT_PAGERANK: PageRankOptions = { damping: 0.85, tolerance: 1e-9, maxRounds: 200 };

/**
 * PageRank over n nodes. Edges are (from[i] -> to[i]) with weight[i]; a node shares its rank in proportion to its
 * edges' weights. Rank of nodes with no outgoing edges is spread over all nodes. Sums to 1.
 */
export function pageRank(n: number, from: Int32Array, to: Int32Array, weight: Float64Array, options: PageRankOptions = DEFAULT_PAGERANK): { rank: Float64Array; rounds: number } {
  const out = new Float64Array(n);
  for (let i = 0; i < from.length; i++) out[from[i]!]! += weight[i]!;
  let rank = new Float64Array(n).fill(1 / n);
  let next = new Float64Array(n);
  let rounds = 0;
  while (rounds < options.maxRounds) {
    rounds++;
    let dangling = 0;
    for (let v = 0; v < n; v++) if (out[v] === 0) dangling += rank[v]!;
    const base = (1 - options.damping) / n + (options.damping * dangling) / n;
    next.fill(base);
    for (let i = 0; i < from.length; i++) {
      const f = from[i]!;
      next[to[i]!]! += (options.damping * rank[f]! * weight[i]!) / out[f]!;
    }
    let change = 0;
    for (let v = 0; v < n; v++) change += Math.abs(next[v]! - rank[v]!);
    [rank, next] = [next, rank];
    if (change < options.tolerance) break;
  }
  return { rank, rounds };
}

/** Log-scale ranks to 0-255: the lowest rank in the index is 0, the highest 255. */
export function rankBytes(rank: Float64Array): Uint8Array {
  const n = rank.length;
  const logs = Array.from(rank, (r) => Math.log(r * n));
  let min = Infinity;
  let max = -Infinity;
  for (const l of logs) {
    if (l < min) min = l;
    if (l > max) max = l;
  }
  const out = new Uint8Array(n);
  if (max - min < 1e-12) return out;
  logs.forEach((l, i) => (out[i] = Math.round((255 * (l - min)) / (max - min))));
  return out;
}

export interface LinkData {
  /** Distinct page-to-page links between indexed pages (self-links dropped). */
  edges: number;
  /** Of those, links between different sites. */
  crossSite: number;
  /** Pages with at least one link from another site. */
  pagesLinked: number;
  ranks: Uint8Array;
  rounds: number;
  /** term -> doc -> number of other sites that used the word in a link to the doc. */
  anchors: Map<string, Map<number, number>>;
  anchorLength: Uint32Array;
  linkingSites: Uint32Array;
  linkingPages: Uint32Array;
}

export class LinkGraph {
  private readonly urlIds = new Map<string, number>();
  private readonly urls: string[] = [];
  private readonly siteIds = new Map<string, number>();
  private readonly hostSite = new Map<string, number>();
  private readonly docSite: number[] = [];
  private readonly from: number[] = [];
  private readonly to: number[] = []; // url ids
  private readonly anchorTo: number[] = []; // url ids
  private readonly anchorSite: number[] = [];
  private readonly anchorText: string[] = [];
  /** Weight of a link inside one site, against 1 for a link from another site. */
  private readonly sameSiteWeight: number;

  constructor(sameSiteWeight = 1) {
    this.sameSiteWeight = sameSiteWeight;
  }

  private site(host: string): number {
    const cached = this.hostSite.get(host);
    if (cached !== undefined) return cached;
    const s = siteOf(host);
    let id = this.siteIds.get(s);
    if (id === undefined) this.siteIds.set(s, (id = this.siteIds.size));
    this.hostSite.set(host, id);
    return id;
  }

  private urlId(url: string): number {
    let id = this.urlIds.get(url);
    if (id === undefined) {
      id = this.urls.length;
      this.urlIds.set(url, id);
      this.urls.push(url);
    }
    return id;
  }

  /** Call for every indexed page, in doc order. */
  addPage(doc: number, pageUrl: string, links: readonly PageLink[]): void {
    const site = this.site(new URL(pageUrl).hostname);
    this.docSite[doc] = site;
    for (const link of links) {
      const target = this.urlId(link.url);
      this.from.push(doc);
      this.to.push(target);
      if (link.text && this.site(new URL(link.url).hostname) !== site) {
        this.anchorTo.push(target);
        this.anchorSite.push(site);
        this.anchorText.push(own(link.text));
      }
    }
  }

  /**
   * Resolve link targets to indexed pages (following recorded redirects, and trying the other scheme), then rank.
   * `docOf` maps an indexed page's URL to its number.
   */
  finish(docs: number, docOf: ReadonlyMap<string, number>, redirects: ReadonlyMap<string, string> = new Map()): LinkData {
    const resolved = new Int32Array(this.urls.length).fill(-1);
    this.urls.forEach((url, id) => {
      let u: string | undefined = url;
      for (let hop = 0; u !== undefined && hop < 6; hop++) {
        const d = docOf.get(u) ?? docOf.get(u.startsWith('https:') ? `http:${u.slice(6)}` : `https:${u.slice(5)}`);
        if (d !== undefined) {
          resolved[id] = d;
          return;
        }
        u = redirects.get(u);
      }
    });

    const seen = new Set<number>();
    const from: number[] = [];
    const to: number[] = [];
    const weight: number[] = [];
    const linkingSites = new Uint32Array(docs);
    const linkingPages = new Uint32Array(docs);
    const sitesSeen = new Set<number>();
    let crossSite = 0;
    for (let i = 0; i < this.from.length; i++) {
      const a = this.from[i]!;
      const b = resolved[this.to[i]!]!;
      if (b < 0 || a === b) continue;
      const key = a * docs + b;
      if (seen.has(key)) continue;
      seen.add(key);
      const cross = this.docSite[a] !== this.docSite[b];
      from.push(a);
      to.push(b);
      weight.push(cross ? 1 : this.sameSiteWeight);
      if (cross) {
        crossSite++;
        linkingPages[b]!++;
        const siteKey = this.docSite[a]! * docs + b;
        if (!sitesSeen.has(siteKey)) {
          sitesSeen.add(siteKey);
          linkingSites[b]!++;
        }
      }
    }
    const { rank, rounds } = pageRank(docs, Int32Array.from(from), Int32Array.from(to), Float64Array.from(weight));

    // Anchor words: each word counted once per linking site.
    const perDoc = new Map<number, Map<string, Set<number>>>();
    for (let i = 0; i < this.anchorTo.length; i++) {
      const doc = resolved[this.anchorTo[i]!]!;
      if (doc < 0) continue;
      let words = perDoc.get(doc);
      if (!words) perDoc.set(doc, (words = new Map<string, Set<number>>()));
      for (const w of new Set(tokenize(this.anchorText[i]!))) {
        if (STOPWORDS.has(w) || ANCHOR_NOISE.has(w) || /^\d+$/.test(w)) continue;
        let sites = words.get(w);
        if (!sites) words.set(w, (sites = new Set()));
        sites.add(this.anchorSite[i]!);
      }
    }
    const anchors = new Map<string, Map<number, number>>();
    const anchorLength = new Uint32Array(docs);
    for (const [doc, words] of perDoc) {
      for (const [w, sites] of words) {
        let list = anchors.get(w);
        if (!list) anchors.set(w, (list = new Map<number, number>()));
        list.set(doc, sites.size);
        anchorLength[doc]! += sites.size;
      }
    }

    let pagesLinked = 0;
    for (const n of linkingPages) if (n > 0) pagesLinked++;
    return { edges: from.length, crossSite, pagesLinked, ranks: rankBytes(rank), rounds, anchors, anchorLength, linkingSites, linkingPages };
  }
}
