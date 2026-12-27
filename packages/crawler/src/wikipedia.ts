#!/usr/bin/env node
/**
 * The intro of the encyclopedia's main articles, for the world index, asked through Wikipedia's public API (their
 * rules ask robots to use it instead of crawling). Text is CC BY-SA and every result links to its article.
 *
 * node packages/crawler/src/wikipedia.ts [--data ~/.cache/searchbr-world] [--days 365]
 *
 * "Main" is the union of the English "vital articles" list (level 5), their Portuguese versions, and the most read
 * articles of each day in both languages. Running it again continues where it stopped.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { USER_AGENT } from './crawler.ts';

const PACE_MS = 400;
const NAMESPACE = /^(special|especial|wikipedia|wikipédia|file|ficheiro|portal|anexo|user|usuário|talk|discussão|category|categoria|help|ajuda|template|predefinição|module|módulo|draft|mediawiki):/i;
const HOME_PAGES = new Set(['Main Page', 'Página principal', '-']);

export const isArticle = (title: string) => !NAMESPACE.test(title) && !HOME_PAGES.has(title);

export interface Intro {
  url: string;
  title: string;
  text: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let last = 0;

/** One request at a time, spaced out; waits as long as the server asks when it says slow down. */
async function ask<T>(url: string, form?: Record<string, string>): Promise<T | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(Math.max(0, last + PACE_MS - Date.now()));
    last = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: form ? 'POST' : 'GET',
        headers: { 'user-agent': USER_AGENT },
        ...(form ? { body: new URLSearchParams(form) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (response.status === 404) return null;
    if (response.status === 429 || response.status >= 500) {
      const wait = Number(response.headers.get('retry-after')) || 30 * (attempt + 1);
      console.log(`asked to wait ${wait} s (${response.status})`);
      await sleep(wait * 1000);
      continue;
    }
    if (!response.ok) throw new Error(`${response.status} from ${url}`);
    const json = (await response.json()) as T & { error?: { code: string; info: string } };
    if (json.error?.code === 'maxlag') {
      await sleep(5000);
      continue;
    }
    if (json.error) throw new Error(json.error.info);
    return json;
  }
  console.log(`gave up on ${url}`);
  return null;
}

interface Page {
  title: string;
  missing?: boolean;
  extract?: string;
  fullurl?: string;
  pageprops?: { disambiguation?: string };
  links?: { title: string }[];
  langlinks?: { title: string }[];
}

interface Answer {
  continue?: Record<string, string>;
  query?: { pages?: Page[]; allpages?: { title: string }[] };
}

/** A query with all its continuations; `each` sees every page of the answer, as often as it comes. */
async function query(lang: string, params: Record<string, string>, each: (answer: NonNullable<Answer['query']>) => void): Promise<void> {
  let next: Record<string, string> = {};
  for (;;) {
    const answer = await ask<Answer>(`https://${lang}.wikipedia.org/w/api.php`, { action: 'query', format: 'json', formatversion: '2', maxlag: '5', ...params, ...next });
    if (answer?.query) each(answer.query);
    if (!answer?.continue) return;
    next = answer.continue;
  }
}

const batches = <T>(list: readonly T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

async function vitalTitles(): Promise<string[]> {
  const lists: string[] = [];
  await query('en', { list: 'allpages', apnamespace: '4', apprefix: 'Vital articles/Level 5/', aplimit: '500' }, (a) => lists.push(...(a.allpages ?? []).map((p) => p.title)));
  const titles = new Set<string>();
  for (const batch of batches(lists, 5)) {
    await query('en', { titles: batch.join('|'), prop: 'links', plnamespace: '0', pllimit: '500' }, (a) => {
      for (const page of a.pages ?? []) for (const l of page.links ?? []) titles.add(l.title);
    });
  }
  return [...titles];
}

async function inPortuguese(titles: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const batch of batches(titles, 50)) {
    await query('en', { titles: batch.join('|'), prop: 'langlinks', lllang: 'pt', lllimit: '500', redirects: '1' }, (a) => {
      for (const page of a.pages ?? []) for (const l of page.langlinks ?? []) out.add(l.title);
    });
  }
  return [...out];
}

async function mostRead(lang: string, days: number): Promise<string[]> {
  const titles = new Set<string>();
  // The last two days are often not published yet.
  for (let back = 2; back < days + 2; back++) {
    const [year, month, day] = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10).split('-');
    const answer = await ask<{ items?: { articles: { article: string }[] }[] }>(
      `https://wikimedia.org/api/rest_v1/metrics/pageviews/top/${lang}.wikipedia/all-access/${year}/${month}/${day}`,
    );
    for (const a of answer?.items?.[0]?.articles ?? []) titles.add(a.article.replaceAll('_', ' '));
  }
  return [...titles];
}

export function readIntros(path: string): Intro[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Intro);
}

async function fetchIntros(lang: string, titles: readonly string[], file: string): Promise<number> {
  const have = readIntros(file);
  const done = new Set(have.flatMap((i) => [i.title, i.url]));
  const todo = titles.filter((t) => isArticle(t) && !done.has(t));
  console.log(`${lang}: ${have.length} articles here, ${todo.length} to ask for`);
  let written = 0;
  let read = 0;
  for (const batch of batches(todo, 20)) {
    const found = new Map<string, Page>();
    await query(lang, { titles: batch.join('|'), prop: 'extracts|info|pageprops', exintro: '1', explaintext: '1', exlimit: '20', inprop: 'url', ppprop: 'disambiguation', redirects: '1' }, (a) => {
      for (const page of a.pages ?? []) found.set(page.title, { ...found.get(page.title), ...page });
    });
    const lines: string[] = [];
    for (const page of found.values()) {
      const text = page.extract?.trim() ?? '';
      if (page.missing || page.pageprops?.disambiguation !== undefined || !page.fullurl || text.length < 80 || done.has(page.fullurl)) continue;
      done.add(page.fullurl);
      lines.push(JSON.stringify({ url: page.fullurl, title: page.title, text }));
    }
    if (lines.length) appendFileSync(file, `${lines.join('\n')}\n`);
    written += lines.length;
    read += batch.length;
    if (read % 2000 === 0) console.log(`${lang}: ${read} of ${todo.length} asked, ${written} kept`);
  }
  return have.length + written;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { data: { type: 'string', default: join(homedir(), '.cache', 'searchbr-world') }, days: { type: 'string', default: '365' } } });
  const dir = resolve(values.data);
  mkdirSync(dir, { recursive: true });
  const days = Number(values.days);

  console.log('listing the vital articles');
  const vital = await vitalTitles();
  // Their pages have moved before, which leaves redirects and no links: better to stop than to build without them.
  if (vital.length < 20_000) throw new Error(`only ${vital.length} vital articles found`);
  console.log(`${vital.length} vital articles; asking for their Portuguese titles`);
  const vitalPt = await inPortuguese(vital);
  console.log(`${vitalPt.length} of them exist in Portuguese; listing the most read of ${days} days`);
  const readPt = await mostRead('pt', days);
  const readEn = await mostRead('en', days);

  // Portuguese first: if anything stops half way, what is here matters more.
  const pt = await fetchIntros('pt', [...new Set([...readPt, ...vitalPt])], join(dir, 'wikipedia-pt.jsonl'));
  const en = await fetchIntros('en', [...new Set([...readEn, ...vital])], join(dir, 'wikipedia-en.jsonl'));
  console.log(`done: ${pt} articles in Portuguese, ${en} in English`);
}
