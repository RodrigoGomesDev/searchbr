/**
 * The query engine. It never sees whole files: it asks a RangeSource for byte ranges and keeps a log of every read,
 * which is what the "read N KB" line and "Show the reads" list are made from. The same code runs in Node (files on
 * disk) and in the browser (HTTP Range requests).
 */

import {
  DOC_RECORD_BYTES,
  HEADER_BYTES,
  decodeDocRecord,
  decodeLex,
  decodePostings,
  decodeSnippets,
  decodeTermBlock,
  type IndexFile,
  type LexBlock,
  type Manifest,
  type Posting,
} from './format.ts';
import { bm25f, explainTerm, idf, type TermExplanation } from './scoring.ts';
import { STOPWORDS } from './stopwords.ts';
import { tokenize } from './tokenize.ts';

export interface RangeSource {
  /** Bytes [offset, offset + length) of an index file. */
  read(file: IndexFile, offset: number, length: number): Promise<Uint8Array>;
  /** A whole small file (manifest.json, lex.bin). */
  readAll(file: IndexFile | 'manifest.json'): Promise<Uint8Array>;
}

export interface Read {
  file: string;
  offset: number;
  length: number;
  why: string;
}

/** Wraps a source and logs every read. */
export class CountingSource implements RangeSource {
  readonly reads: Read[] = [];
  private readonly inner: RangeSource;
  private why = '';

  constructor(inner: RangeSource) {
    this.inner = inner;
  }

  because(why: string): this {
    this.why = why;
    return this;
  }

  async read(file: IndexFile, offset: number, length: number): Promise<Uint8Array> {
    const data = await this.inner.read(file, offset, length);
    this.reads.push({ file, offset, length: data.length, why: this.why });
    return data;
  }

  async readAll(file: IndexFile | 'manifest.json'): Promise<Uint8Array> {
    const data = await this.inner.readAll(file);
    this.reads.push({ file, offset: 0, length: data.length, why: this.why });
    return data;
  }

  get bytes(): number {
    return this.reads.reduce((sum, r) => sum + r.length, 0);
  }
}

export interface Result {
  doc: number;
  url: string;
  title: string;
  snippet: string;
  score: number;
  /** Per query word: where it was found and how much it gave. */
  why: TermExplanation[];
}

export interface SearchOutcome {
  query: string;
  /** Words actually looked up (after folding and dropping stopwords). */
  terms: string[];
  /** Words not in the index at all. */
  missing: string[];
  /** How many pages had at least one of the words. */
  matched: number;
  results: Result[];
  reads: Read[];
  bytes: number;
}

/** Binary search: the last block whose first term is <= term. */
function findBlock(lex: readonly LexBlock[], term: string): LexBlock | undefined {
  let lo = 0;
  let hi = lex.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lex[mid]!.firstTerm <= term) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found < 0 ? undefined : lex[found];
}

/** Query words: folded, deduplicated; stopwords dropped unless the query is only stopwords. */
export function queryTerms(query: string): string[] {
  const all = [...new Set(tokenize(query))];
  const content = all.filter((t) => !STOPWORDS.has(t));
  return content.length > 0 ? content : all;
}

export class SearchIndex {
  readonly manifest: Manifest;
  private readonly lex: LexBlock[];
  private readonly source: RangeSource;

  private constructor(source: RangeSource, manifest: Manifest, lex: LexBlock[]) {
    this.source = source;
    this.manifest = manifest;
    this.lex = lex;
  }

  static async open(source: RangeSource): Promise<SearchIndex> {
    const manifest = JSON.parse(new TextDecoder().decode(await source.readAll('manifest.json'))) as Manifest;
    const lex = decodeLex(await source.readAll('lex.bin'));
    return new SearchIndex(source, manifest, lex);
  }

  /** Startup cost the first query pays once (manifest + lex). */
  /**
   * Top k pages for a query. At most `maxPerSite` results come from one host, so one big site cannot fill the
   * page; candidates are read in score order until k are accepted (each costs one small record + snippet read).
   */
  async search(query: string, k = 10, maxPerSite = 2): Promise<SearchOutcome> {
    const src = new CountingSource(this.source);
    const { docs: totalDocs, bm25, avgLength } = this.manifest;
    const terms = queryTerms(query);
    const missing: string[] = [];
    const lists: { term: string; df: number; postings: Posting[] }[] = [];

    for (const term of terms) {
      const block = findBlock(this.lex, term);
      if (!block) {
        missing.push(term);
        continue;
      }
      const entries = decodeTermBlock(await src.because(`dicionário: “${term}”`).read('terms.bin', block.offset, block.length));
      const entry = entries.find((e) => e.term === term);
      if (!entry) {
        missing.push(term);
        continue;
      }
      const data = await src.because(`páginas com “${term}”`).read('post.bin', entry.postOffset, entry.postLength);
      lists.push({ term, df: entry.df, postings: decodePostings(data, entry.df) });
    }

    // Score every page that has at least one word (exhaustive for now; milestone 2 skips blocks that cannot win).
    const scores = new Map<number, number>();
    for (const list of lists) {
      const i = idf(totalDocs, list.df);
      for (const p of list.postings) scores.set(p.doc, (scores.get(p.doc) ?? 0) + bm25f(p.wtf, i, bm25.k1));
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);

    const results: Result[] = [];
    const perSite = new Map<string, number>();
    for (const [doc, score] of ranked) {
      if (results.length >= k) break;
      const record = decodeDocRecord(await src.because('tamanho da página').read('docs.bin', HEADER_BYTES + doc * DOC_RECORD_BYTES, DOC_RECORD_BYTES));
      const snip = decodeSnippets(await src.because('título e trechos').read('snip.bin', record.snipOffset, record.snipLength));
      const host = hostOf(snip.url);
      const seen = perSite.get(host) ?? 0;
      if (seen >= maxPerSite) continue;
      perSite.set(host, seen + 1);
      const why = lists
        .map((list) => {
          const p = list.postings.find((x) => x.doc === doc);
          return p ? explainTerm(list.term, list.df, totalDocs, p.tf, record.length, avgLength, bm25) : null;
        })
        .filter((x): x is TermExplanation => x !== null);
      results.push({ doc, url: snip.url, title: snip.title, snippet: pickSnippet(snip.snippets, terms), score, why });
    }

    return { query, terms, missing, matched: scores.size, results, reads: src.reads, bytes: src.bytes };
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** The stored sentence that holds the most query words (ties: the earlier one). */
export function pickSnippet(snippets: readonly string[], terms: readonly string[]): string {
  let best = snippets[0] ?? '';
  let bestHits = -1;
  for (const s of snippets) {
    const words = new Set(tokenize(s));
    const hits = terms.filter((t) => words.has(t)).length;
    if (hits > bestHits) {
      best = s;
      bestHits = hits;
    }
  }
  return best;
}
