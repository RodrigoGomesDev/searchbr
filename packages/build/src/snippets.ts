/**
 * The index keeps no copy of a page's text, only up to four sentences: the ones that cover the page's most frequent
 * words. The result card later shows the stored sentence with the most query words.
 */

import { STOPWORDS, tokenize } from '@searchbr/core';

export const MAX_SNIPPETS = 4;
const MIN_CHARS = 40;
const MAX_CHARS = 220;

function shorten(sentence: string): string {
  if (sentence.length <= MAX_CHARS) return sentence;
  const cut = sentence.lastIndexOf(' ', MAX_CHARS - 1);
  return `${sentence.slice(0, cut > MIN_CHARS ? cut : MAX_CHARS - 1)}…`;
}

export function splitSentences(body: string): string[] {
  return body
    .split(/\n+|(?<=[.!?;])\s+(?=[\p{Lu}\p{N}"“(])/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_CHARS);
}

export function chooseSnippets(body: string, title: string): string[] {
  const sentences = splitSentences(body).slice(0, 400);
  if (sentences.length === 0) {
    const fallback = body.trim() || title;
    return fallback ? [shorten(fallback.replace(/\s+/g, ' '))] : [];
  }
  const counts = new Map<string, number>();
  for (const w of tokenize(body)) if (w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
  const topWords = new Set([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([w]) => w));
  const wordsOf = sentences.map((s) => new Set(tokenize(s).filter((w) => topWords.has(w))));
  const covered = new Set<string>();
  const picked: number[] = [];
  // Greedy cover: each pick adds the most top words not yet covered.
  for (let round = 0; round < MAX_SNIPPETS; round++) {
    let best = -1;
    let bestGain = 0;
    wordsOf.forEach((words, i) => {
      if (picked.includes(i)) return;
      let gain = 0;
      for (const w of words) if (!covered.has(w)) gain++;
      if (gain > bestGain) {
        best = i;
        bestGain = gain;
      }
    });
    if (best < 0) break;
    picked.push(best);
    for (const w of wordsOf[best]!) covered.add(w);
  }
  if (picked.length === 0) picked.push(0);
  return picked.sort((a, b) => a - b).map((i) => shorten(sentences[i]!.replace(/\s+/g, ' ')));
}
