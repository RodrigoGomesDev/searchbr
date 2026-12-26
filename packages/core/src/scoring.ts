/**
 * BM25F: each field's term count is divided by how long that field is compared to the average, then the fields are
 * added with their boosts (title 3, headings 2, body 1, links from other sites 2), then saturated once with k1, then times how rare the word
 * is (idf). The builder stores the field-combined count (tf~) per posting; the browser only does the last step.
 */

import { FIELDS, type Bm25Settings, type Field } from './format.ts';

export function idf(totalDocs: number, df: number): number {
  return Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
}

/** Length normalization of one field: 1 - b + b * length / average. */
export function lengthNorm(b: number, length: number, average: number): number {
  return 1 - b + (b * length) / (average > 0 ? average : 1);
}

/** tf~ = sum over fields of boost * tf / lengthNorm. */
export function weightedTf(tf: Record<Field, number>, length: Record<Field, number>, avg: Record<Field, number>, s: Bm25Settings): number {
  let sum = 0;
  for (const f of FIELDS) if (tf[f] > 0) sum += (s.boosts[f] * tf[f]) / lengthNorm(s.b[f], length[f], avg[f]);
  return sum;
}

/** One word's score in one page. */
export function bm25f(wtf: number, idfValue: number, k1: number): number {
  return wtf <= 0 ? 0 : (idfValue * wtf * (k1 + 1)) / (k1 + wtf);
}

export interface FieldPart {
  field: Field;
  tf: number;
  length: number;
  average: number;
  /** This field's share of the word's score. */
  score: number;
}

export interface TermExplanation {
  term: string;
  df: number;
  idf: number;
  score: number;
  fields: FieldPart[];
}

/** Split one word's score into the fields it came from, for "Why here?". Exact (not quantized). */
export function explainTerm(term: string, df: number, totalDocs: number, tf: Record<Field, number>, length: Record<Field, number>, avg: Record<Field, number>, s: Bm25Settings): TermExplanation {
  const i = idf(totalDocs, df);
  const wtf = weightedTf(tf, length, avg, s);
  const score = bm25f(wtf, i, s.k1);
  const fields: FieldPart[] = [];
  for (const f of FIELDS) {
    if (tf[f] === 0) continue;
    const part = (s.boosts[f] * tf[f]) / lengthNorm(s.b[f], length[f], avg[f]);
    fields.push({ field: f, tf: tf[f], length: length[f], average: avg[f], score: wtf > 0 ? (score * part) / wtf : 0 });
  }
  return { term, df, idf: i, score, fields };
}
