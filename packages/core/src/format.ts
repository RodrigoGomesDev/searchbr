/**
 * Index format v1. Every .bin file starts with an 8-byte header: "SBR1" and a u32 version. Offsets are from the
 * start of the file. Integers are LEB128 varints unless said otherwise; fixed-width values are little-endian.
 *
 * lex.bin    (read whole, small)  varint blockCount, then per block: string firstTerm, varint offset, varint length
 *                                 (the block's place in terms.bin)
 * terms.bin  blocks of up to TERMS_PER_BLOCK terms, sorted. Per block: varint count, then per term:
 *            varint shared prefix bytes, varint suffix length, suffix bytes, varint df, varint postOffset, varint postLength
 * post.bin   per term, df postings in docID order: varint docID delta, varint tf title, varint tf headings,
 *            varint tf body, u16 weighted tf * WTF_SCALE (BM25F, length-normalized at build time)
 * docs.bin   DOC_RECORD_BYTES per doc: u32 snipOffset, u32 snipLength, u16 title length, u16 headings length,
 *            u32 body length (in words), u32 reserved (link score, later)
 * snip.bin   per doc: string url, string title, varint n, n strings (stored snippet sentences)
 * manifest.json  counts, average field lengths, BM25 settings, sizes and CRC-32 of every file
 */

import { ByteReader, ByteWriter, sharedPrefixBytes } from './codec.ts';

export const MAGIC = 'SBR1';
export const FORMAT_VERSION = 1;
export const HEADER_BYTES = 8;
export const TERMS_PER_BLOCK = 64;
export const DOC_RECORD_BYTES = 20;
export const WTF_SCALE = 64;
export const FILES = ['lex.bin', 'terms.bin', 'post.bin', 'docs.bin', 'snip.bin'] as const;
export type IndexFile = (typeof FILES)[number];

export type Field = 'title' | 'headings' | 'body';
export const FIELDS: readonly Field[] = ['title', 'headings', 'body'];

export interface Bm25Settings {
  k1: number;
  b: number;
  boosts: Record<Field, number>;
}

export const DEFAULT_BM25: Bm25Settings = { k1: 1.2, b: 0.75, boosts: { title: 3, headings: 2, body: 1 } };

export interface Manifest {
  format: number;
  builtAt: string;
  docs: number;
  terms: number;
  sites: number;
  avgLength: Record<Field, number>;
  bm25: Bm25Settings;
  files: Record<IndexFile, { bytes: number; crc32: number }>;
}

export function writeHeader(w: ByteWriter): void {
  for (const ch of MAGIC) w.u8(ch.charCodeAt(0));
  w.u32(FORMAT_VERSION);
}

export function checkHeader(data: Uint8Array, file: string): void {
  const magic = String.fromCharCode(...data.subarray(0, 4));
  const version = new DataView(data.buffer, data.byteOffset + 4, 4).getUint32(0, true);
  if (magic !== MAGIC || version !== FORMAT_VERSION) throw new Error(`${file}: not a searchbr v${FORMAT_VERSION} file`);
}

export interface TermEntry {
  term: string;
  df: number;
  postOffset: number;
  postLength: number;
}

export interface LexBlock {
  firstTerm: string;
  offset: number;
  length: number;
}

/** Encode one block of sorted terms with front coding. */
export function encodeTermBlock(entries: readonly TermEntry[]): Uint8Array {
  const w = new ByteWriter(entries.length * 16);
  w.varint(entries.length);
  let prev = new Uint8Array(0);
  const enc = new TextEncoder();
  for (const e of entries) {
    const bytes = enc.encode(e.term);
    const shared = sharedPrefixBytes(prev, bytes);
    w.varint(shared);
    w.varint(bytes.length - shared);
    w.bytes(bytes.subarray(shared));
    w.varint(e.df);
    w.varint(e.postOffset);
    w.varint(e.postLength);
    prev = bytes;
  }
  return w.finish();
}

export function decodeTermBlock(data: Uint8Array): TermEntry[] {
  const r = new ByteReader(data);
  const count = r.varint();
  const out: TermEntry[] = [];
  let prev = new Uint8Array(0);
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    const shared = r.varint();
    const suffix = r.bytes(r.varint());
    const bytes = new Uint8Array(shared + suffix.length);
    bytes.set(prev.subarray(0, shared));
    bytes.set(suffix, shared);
    out.push({ term: dec.decode(bytes), df: r.varint(), postOffset: r.varint(), postLength: r.varint() });
    prev = bytes;
  }
  return out;
}

export function encodeLex(blocks: readonly LexBlock[]): Uint8Array {
  const w = new ByteWriter();
  writeHeader(w);
  w.varint(blocks.length);
  for (const b of blocks) {
    w.string(b.firstTerm);
    w.varint(b.offset);
    w.varint(b.length);
  }
  return w.finish();
}

export function decodeLex(data: Uint8Array): LexBlock[] {
  checkHeader(data, 'lex.bin');
  const r = new ByteReader(data, HEADER_BYTES);
  const n = r.varint();
  const out: LexBlock[] = [];
  for (let i = 0; i < n; i++) out.push({ firstTerm: r.string(), offset: r.varint(), length: r.varint() });
  return out;
}

export interface Posting {
  doc: number;
  tf: Record<Field, number>;
  /** Length-normalized, boosted term frequency (BM25F's tf~), as stored (quantized). */
  wtf: number;
}

export function encodePostings(postings: readonly Posting[]): Uint8Array {
  const w = new ByteWriter(postings.length * 6);
  let prev = 0;
  for (const p of postings) {
    w.varint(p.doc - prev);
    w.varint(p.tf.title);
    w.varint(p.tf.headings);
    w.varint(p.tf.body);
    w.u16(Math.min(65535, Math.round(p.wtf * WTF_SCALE)));
    prev = p.doc;
  }
  return w.finish();
}

export function decodePostings(data: Uint8Array, count: number): Posting[] {
  const r = new ByteReader(data);
  const out: Posting[] = [];
  let doc = 0;
  for (let i = 0; i < count; i++) {
    doc += r.varint();
    const tf = { title: r.varint(), headings: r.varint(), body: r.varint() };
    out.push({ doc, tf, wtf: r.u16() / WTF_SCALE });
  }
  return out;
}

export interface DocRecord {
  snipOffset: number;
  snipLength: number;
  length: Record<Field, number>;
}

export function encodeDocRecord(w: ByteWriter, d: DocRecord): void {
  w.u32(d.snipOffset);
  w.u32(d.snipLength);
  w.u16(Math.min(65535, d.length.title));
  w.u16(Math.min(65535, d.length.headings));
  w.u32(d.length.body);
  w.u32(0);
}

export function decodeDocRecord(data: Uint8Array): DocRecord {
  const r = new ByteReader(data);
  const snipOffset = r.u32();
  const snipLength = r.u32();
  return { snipOffset, snipLength, length: { title: r.u16(), headings: r.u16(), body: r.u32() } };
}

export interface DocSnippets {
  url: string;
  title: string;
  snippets: string[];
}

export function encodeSnippets(d: DocSnippets): Uint8Array {
  const w = new ByteWriter(256);
  w.string(d.url);
  w.string(d.title);
  w.varint(d.snippets.length);
  for (const s of d.snippets) w.string(s);
  return w.finish();
}

export function decodeSnippets(data: Uint8Array): DocSnippets {
  const r = new ByteReader(data);
  const url = r.string();
  const title = r.string();
  const n = r.varint();
  const snippets: string[] = [];
  for (let i = 0; i < n; i++) snippets.push(r.string());
  return { url, title, snippets };
}
