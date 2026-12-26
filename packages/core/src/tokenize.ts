/**
 * Turns text into the words the index stores and the query looks up.
 *
 * Rules (the index and the browser must agree on them byte for byte):
 * 1. Compatibility-decompose (NFKD): "ﬁ" -> "fi", "º" -> "o", "²" -> "2", "ç" -> "c" + mark.
 * 2. Drop combining marks and lowercase: "Ação" -> "acao".
 * 3. A word is a run of letters and digits; anything else splits. "guarda-chuva" -> "guarda", "chuva";
 *    "R$ 10" -> "r", "10"; "1.204" -> "1", "204" (no guessing whether "." or "," is a thousands mark).
 * 4. Words longer than MAX_TOKEN_LENGTH are dropped: they are hashes, base64 or glued garbage, never queries.
 */

export const MAX_TOKEN_LENGTH = 64;

const MARKS = /\p{M}+/gu;
const WORD = /[\p{L}\p{N}]+/gu;

/** Accent and case folding only, no splitting. */
export function fold(text: string): string {
  // Twice, because each step can undo the other: "ℌ" decomposes to an uppercase "H", and lowercasing "İ" adds a
  // combining dot. After two rounds the result is a fixed point (checked by the property tests).
  const once = text.normalize('NFKD').replace(MARKS, '').toLowerCase();
  return once.normalize('NFKD').replace(MARKS, '').toLowerCase();
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of fold(text).matchAll(WORD)) {
    const word = match[0];
    if (word.length <= MAX_TOKEN_LENGTH) out.push(word);
  }
  return out;
}
