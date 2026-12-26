/**
 * HTML to text, in three fields: title, headings (h1-h3) and body (everything else that is visible content).
 * Dropped: scripts, styles and other raw-text elements, and the parts of a page that repeat on every page of a site
 * (nav, footer, aside, select, form controls). One pass over the string, no DOM.
 */

import { decodeEntities } from '@searchbr/crawler';

export interface PageText {
  title: string;
  headings: string;
  body: string;
}

const RAW = new Set(['script', 'style', 'template', 'noscript', 'textarea', 'xmp', 'svg', 'math', 'iframe', 'object', 'canvas']);
const DROP = new Set(['nav', 'footer', 'aside', 'select', 'button', 'label', 'dialog']);
const HEADING = new Set(['h1', 'h2', 'h3']);
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'tr', 'table', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'figure', 'figcaption', 'address', 'form', 'fieldset', 'legend', 'caption',
]);
const CELL = new Set(['td', 'th']);

/** Where the closing ">" of a tag is, skipping quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let j = from; j < html.length; j++) {
    const ch = html[j];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return j;
    }
  }
  return html.length;
}

function clean(text: string): string {
  return text
    .replace(/[ \t\f\v\u00a0\u200b]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

export function htmlToText(html: string): PageText {
  let title = '';
  let headings = '';
  let body = '';
  let inTitle = false;
  let headingDepth = 0;
  const dropDepth = new Map<string, number>();
  let dropping = 0;

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    const textEnd = lt < 0 ? html.length : lt;
    if (textEnd > i && dropping === 0) {
      const text = decodeEntities(html.slice(i, textEnd).replace(/\s+/g, ' '));
      if (inTitle) title += text;
      else if (headingDepth > 0) headings += text;
      else body += text;
    }
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const isEnd = html[lt + 1] === '/';
    const m = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(lt + (isEnd ? 2 : 1), lt + 40));
    if (!m) {
      if (html[lt + 1] === '!' || html[lt + 1] === '?') {
        const end = html.indexOf('>', lt);
        i = end < 0 ? html.length : end + 1;
      } else {
        // A bare "<" in text.
        if (dropping === 0 && !inTitle) body += '<';
        i = lt + 1;
      }
      continue;
    }
    const name = m[0].toLowerCase();
    const end = tagEnd(html, lt + 1 + m[0].length);
    const selfClosing = html[end - 1] === '/';
    i = end + 1;

    if (!isEnd && RAW.has(name)) {
      const closer = new RegExp(`</${name}\\s*>`, 'gi');
      closer.lastIndex = i;
      const close = closer.exec(html);
      i = close ? close.index + close[0].length : html.length;
      continue;
    }
    if (DROP.has(name) && !selfClosing) {
      const d = dropDepth.get(name) ?? 0;
      const next = isEnd ? Math.max(0, d - 1) : d + 1;
      dropDepth.set(name, next);
      dropping += next - d;
      continue;
    }
    if (name === 'title') {
      inTitle = !isEnd && !selfClosing;
      continue;
    }
    if (HEADING.has(name)) {
      headingDepth = isEnd ? Math.max(0, headingDepth - 1) : headingDepth + 1;
      headings += '\n';
      continue;
    }
    if (dropping > 0) continue;
    if (BLOCK.has(name)) body += '\n';
    else if (CELL.has(name)) body += ' ';
    else if (name === 'img' && !isEnd) {
      // Alt text is content (often the only text of a banner link).
      const alt = /\balt\s*=\s*("([^"]*)"|'([^']*)')/i.exec(html.slice(lt, end));
      const value = alt ? (alt[2] ?? alt[3] ?? '') : '';
      if (value.trim()) body += ` ${decodeEntities(value)} `;
    }
  }
  return { title: clean(title).replace(/\n/g, ' '), headings: clean(headings), body: clean(body) };
}
