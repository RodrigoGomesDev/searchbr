/**
 * Personal data that must never reach the index or a snippet: e-mail addresses, phone numbers and numbers shaped
 * like a CPF or a CNPJ. They are removed from the page text before anything is counted or stored, and the build
 * fails if any stored snippet still matches (checkSnippets).
 */

const PATTERNS: readonly RegExp[] = [
  // e-mail, also the common "nome [at] dominio" spelling
  /[\p{L}\p{N}._%+-]+\s*(?:@|\[at\]|\(at\))\s*[\p{L}\p{N}-]+(?:\s*(?:\.|\[dot\]|\(dot\))\s*[\p{L}\p{N}-]+)+/giu,
  // CNPJ: 12.345.678/0001-90 and 14 bare digits
  /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g,
  // CPF: 123.456.789-09 and 11 bare digits
  /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g,
  /\b\d{11}\b/g,
  // phone with area code: (41) 3360-5000, 41 99999-9999, +55 41 3360 5000
  /(?:\+?55[\s.-]?)?\(\d{2}\)[\s.-]?9?\d{4}[\s.-]?\d{4}\b/g,
  /(?:\+?55[\s.-]?)?\b\d{2}[\s.-]9?\d{4}[\s.-]\d{4}\b/g,
  /\+55[\s.-]?\d{2}[\s.-]?9?\d{4}[\s.-]?\d{4}\b/g,
  // mobile without area code: 99999-9999
  /\b9\d{4}-\d{4}\b/g,
  // service numbers: 0800 123 4567
  /\b0[38]00[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
];

export function stripPII(text: string): string {
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, ' ');
  return out;
}

export function findPII(text: string): string | null {
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
}
