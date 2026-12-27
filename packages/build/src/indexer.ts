/**
 * Builds the index files from pages given in URL order (host, then path), so pages of one site get neighbouring
 * numbers. Everything is kept in memory, the postings in compact blocks (postings.ts).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ByteWriter,
  DEFAULT_BM25,
  DEFAULT_RANKING,
  FIELDS,
  FORMAT_VERSION,
  TERMS_PER_BLOCK,
  crc32,
  encodeDocRecord,
  encodeLex,
  encodePostings,
  encodeRanks,
  encodeSnippets,
  encodeTermBlock,
  tokenize,
  weightedTf,
  writeHeader,
  type Bm25Settings,
  type Field,
  type IndexFile,
  type LexBlock,
  type Manifest,
  type Posting,
  type RankingSettings,
  type TermEntry,
} from '@searchbr/core';
import { LinkGraph, type LinkData } from './linkgraph.ts';
import type { PageLink } from './links.ts';
import { own } from './own.ts';
import { findPII, stripPII } from './pii.ts';
import { PostingLog, packCounts, unpackCounts, type WordPostings } from './postings.ts';
import { chooseSnippets } from './snippets.ts';
import type { PageText } from './text.ts';

function decodeURIComponentSafe(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

export interface BuildStats {
  docs: number;
  terms: number;
  postings: number;
  sites: number;
  skippedForPII: number;
  bytes: Record<IndexFile, number>;
  bytesPerDoc: number;
  links: Omit<LinkData, 'ranks' | 'anchors' | 'anchorLength' | 'linkingSites' | 'linkingPages'> & { anchorWords: number };
}

/**
 * Links inside one site are mostly menus: they weigh 0.2 against 1 for a link from another site. Chosen on the judged
 * set (docs/decisions.md 11).
 */
export const DEFAULT_SAME_SITE_WEIGHT = 0.2;

export interface BuilderOptions {
  bm25?: Bm25Settings;
  ranking?: RankingSettings;
  /** PageRank weight of a link inside one site (a link from another site weighs 1). */
  sameSiteWeight?: number;
}

export class IndexBuilder {
  private readonly words = new Map<string, number>(); // word -> its number in the log
  private readonly log = new PostingLog();
  private readonly lengths: Record<Field, number>[] = [];
  private readonly snippets: Uint8Array[] = [];
  private readonly sites = new Set<string>();
  private readonly docOf = new Map<string, number>();
  private readonly graph: LinkGraph;
  private readonly bm25: Bm25Settings;
  private readonly ranking: RankingSettings;
  skippedForPII = 0;

  constructor(options: BuilderOptions = {}) {
    this.bm25 = options.bm25 ?? DEFAULT_BM25;
    this.ranking = options.ranking ?? DEFAULT_RANKING;
    this.graph = new LinkGraph(options.sameSiteWeight ?? DEFAULT_SAME_SITE_WEIGHT);
  }

  get size(): number {
    return this.lengths.length;
  }

  /**
   * Add one page; it gets the next number. Callers add pages host by host (see crawl-input.ts) so that a site's
   * pages have neighbouring numbers. PII is removed here, before anything is counted or stored.
   */
  add(url: string, page: PageText, links: readonly PageLink[] = []): number {
    // An address that itself looks like personal data (an e-mail in the path, a CPF as an id) is left out whole.
    if (findPII(decodeURIComponentSafe(url))) {
      this.skippedForPII++;
      return -1;
    }
    const doc = this.lengths.length;
    const fields: Record<Exclude<Field, 'anchor'>, string> = { title: stripPII(page.title), headings: stripPII(page.headings), body: stripPII(page.body) };
    const counts = new Map<string, [number, number, number]>();
    const length: Record<Field, number> = { title: 0, headings: 0, body: 0, anchor: 0 };
    (['title', 'headings', 'body'] as const).forEach((field, fi) => {
      const words = tokenize(fields[field]);
      length[field] = words.length;
      for (const w of words) {
        let c = counts.get(w);
        if (!c) counts.set(w, (c = [0, 0, 0]));
        c[fi]!++;
      }
    });
    for (const [term, c] of counts) {
      let word = this.words.get(term);
      if (word === undefined) this.words.set(own(term), (word = this.words.size));
      this.log.add(word, packCounts(c[0], c[1], c[2]));
    }
    this.log.endPage();
    this.lengths.push(length);
    const title = fields.title.trim() || url;
    const snippets = chooseSnippets(fields.body, fields.title);
    // Build check: nothing stored may still look like personal data (the filter above should make this impossible).
    for (const stored of [title, ...snippets]) {
      const leak = findPII(stored);
      if (leak) throw new Error(`build check failed: personal data pattern in stored text of ${url}: "${leak}"`);
    }
    this.snippets.push(encodeSnippets({ url, title, snippets }));
    this.sites.add(new URL(url).hostname);
    this.docOf.set(url, doc);
    this.graph.addPage(doc, url, links);
    return doc;
  }

  /** Writes the index, once. `redirects` maps a URL that redirected to where it went (from the crawl), so links to it still count. */
  write(outDir: string, redirects: ReadonlyMap<string, string> = new Map()): BuildStats {
    mkdirSync(outDir, { recursive: true });
    const docs = this.lengths.length;
    const links = this.graph.finish(docs, this.docOf, redirects);
    this.lengths.forEach((l, doc) => (l.anchor = links.anchorLength[doc]!));
    const avg: Record<Field, number> = { title: 0, headings: 0, body: 0, anchor: 0 };
    for (const l of this.lengths) for (const f of FIELDS) avg[f] += l[f] / Math.max(docs, 1);

    // snip.bin and docs.bin
    const snip = new ByteWriter(1 << 20);
    writeHeader(snip);
    const docsBin = new ByteWriter(8 + docs * 24);
    writeHeader(docsBin);
    this.snippets.forEach((bytes, doc) => {
      encodeDocRecord(docsBin, {
        snipOffset: snip.length,
        snipLength: bytes.length,
        length: this.lengths[doc]!,
        linkingSites: links.linkingSites[doc]!,
        linkingPages: links.linkingPages[doc]!,
      });
      snip.bytes(bytes);
    });

    // post.bin, terms.bin, lex.bin: page words and anchor words merged per term, in doc order.
    const terms = [...new Set([...this.words.keys(), ...links.anchors.keys()])].sort();
    const postingsOf = this.log.byWord();
    const none: WordPostings = { docs: new Uint32Array(0), counts: new Uint32Array(0) };
    const post = new ByteWriter(1 << 22);
    writeHeader(post);
    const termsBin = new ByteWriter(1 << 20);
    writeHeader(termsBin);
    const lex: LexBlock[] = [];
    let block: TermEntry[] = [];
    let totalPostings = 0;
    const flush = () => {
      if (block.length === 0) return;
      const bytes = encodeTermBlock(block);
      lex.push({ firstTerm: block[0]!.term, offset: termsBin.length, length: bytes.length });
      termsBin.bytes(bytes);
      block = [];
    };
    for (const term of terms) {
      const word = this.words.get(term);
      const inPages = word === undefined ? none : postingsOf(word);
      const anchor = links.anchors.get(term);
      const anchorDocs = anchor ? [...anchor.keys()].sort((a, b) => a - b) : [];
      const list: Posting[] = [];
      const push = (doc: number, title: number, headings: number, body: number) => {
        const tf = { title, headings, body, anchor: anchor?.get(doc) ?? 0 };
        list.push({ doc, tf, wtf: weightedTf(tf, this.lengths[doc]!, avg, this.bm25) });
      };
      let a = 0;
      for (let i = 0; i < inPages.docs.length; i++) {
        const doc = inPages.docs[i]!;
        while (a < anchorDocs.length && anchorDocs[a]! < doc) push(anchorDocs[a++]!, 0, 0, 0);
        if (anchorDocs[a] === doc) a++;
        push(doc, ...unpackCounts(inPages.counts[i]!));
      }
      while (a < anchorDocs.length) push(anchorDocs[a++]!, 0, 0, 0);
      const bytes = encodePostings(list);
      block.push({ term, df: list.length, postOffset: post.length, postLength: bytes.length });
      post.bytes(bytes);
      totalPostings += list.length;
      if (block.length === TERMS_PER_BLOCK) flush();
    }
    flush();

    const files: Record<IndexFile, Uint8Array> = {
      'lex.bin': encodeLex(lex),
      'terms.bin': termsBin.finish(),
      'post.bin': post.finish(),
      'docs.bin': docsBin.finish(),
      'rank.bin': encodeRanks(links.ranks),
      'snip.bin': snip.finish(),
    };
    const manifest: Manifest = {
      format: FORMAT_VERSION,
      builtAt: new Date().toISOString(),
      docs,
      terms: terms.length,
      sites: this.sites.size,
      avgLength: avg,
      bm25: this.bm25,
      ranking: this.ranking,
      links: { edges: links.edges, crossSite: links.crossSite, pagesLinked: links.pagesLinked },
      files: {} as Manifest['files'],
    };
    const bytes = {} as Record<IndexFile, number>;
    for (const [name, data] of Object.entries(files) as [IndexFile, Uint8Array][]) {
      writeFileSync(join(outDir, name), data);
      manifest.files[name] = { bytes: data.length, crc32: crc32(data) };
      bytes[name] = data.length;
    }
    writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const total = Object.values(bytes).reduce((a, b) => a + b, 0);
    return {
      docs,
      terms: terms.length,
      postings: totalPostings,
      sites: this.sites.size,
      skippedForPII: this.skippedForPII,
      bytes,
      bytesPerDoc: docs ? total / docs : 0,
      links: { edges: links.edges, crossSite: links.crossSite, pagesLinked: links.pagesLinked, rounds: links.rounds, anchorWords: links.anchors.size },
    };
  }
}
