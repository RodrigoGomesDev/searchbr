/**
 * Postings, written down page by page and handed back word by word at the end. They live outside the JavaScript heap,
 * eight bytes each: a few hundred thousand pages make some 70 million of them.
 */

const BLOCK_BITS = 20;
const BLOCK = 1 << BLOCK_BITS;

/** A page's counts of one word in four bytes: title and headings up to 255, body up to 65535. */
export function packCounts(title: number, headings: number, body: number): number {
  return ((Math.min(title, 255) << 24) | (Math.min(headings, 255) << 16) | Math.min(body, 65535)) >>> 0;
}

export function unpackCounts(packed: number): [title: number, headings: number, body: number] {
  return [packed >>> 24, (packed >>> 16) & 255, packed & 65535];
}

/** One word's postings, in page order. */
export interface WordPostings {
  docs: Uint32Array;
  counts: Uint32Array;
}

export class PostingLog {
  private words: Uint32Array[] = [];
  private counts: Uint32Array[] = [];
  /** For each page, how many postings were written down up to its last one. */
  private readonly pageEnds: number[] = [];
  private readonly perWord: number[] = [];
  private size = 0;

  /** Word numbers are given in order: 0, 1, 2... */
  add(word: number, counts: number): void {
    const at = this.size & (BLOCK - 1);
    if (at === 0) {
      this.words.push(new Uint32Array(BLOCK));
      this.counts.push(new Uint32Array(BLOCK));
    }
    this.words[this.size >>> BLOCK_BITS]![at] = word;
    this.counts[this.size >>> BLOCK_BITS]![at] = counts;
    this.perWord[word] = (this.perWord[word] ?? 0) + 1;
    this.size++;
  }

  endPage(): void {
    this.pageEnds.push(this.size);
  }

  /** Sorts the postings by word. The log is empty afterwards. */
  byWord(): (word: number) => WordPostings {
    const start = new Uint32Array(this.perWord.length + 1);
    for (let w = 0; w < this.perWord.length; w++) start[w + 1] = start[w]! + this.perWord[w]!;
    const next = start.slice(0, -1);
    const docs = new Uint32Array(this.size);
    const counts = new Uint32Array(this.size);
    let i = 0;
    this.pageEnds.forEach((end, doc) => {
      for (; i < end; i++) {
        const block = i >>> BLOCK_BITS;
        const at = i & (BLOCK - 1);
        const to = next[this.words[block]![at]!]!++;
        docs[to] = doc;
        counts[to] = this.counts[block]![at]!;
      }
    });
    this.words = [];
    this.counts = [];
    this.size = 0;
    return (word) => ({ docs: docs.subarray(start[word], start[word + 1]), counts: counts.subarray(start[word], start[word + 1]) });
  }
}
