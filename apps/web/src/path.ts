/**
 * "Seu caminho hoje": today's searches and the pages opened from each. Kept only in this browser (localStorage),
 * never sent anywhere, and thrown away when the day changes.
 */

export interface PathPage {
  url: string;
  title: string;
}

export interface PathSearch {
  query: string;
  at: number;
  pages: PathPage[];
}

const KEY = 'searchbr.path.v1';

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function loadPath(): PathSearch[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { day: string; searches: PathSearch[] } | null;
    return raw && raw.day === today() ? raw.searches : [];
  } catch {
    return [];
  }
}

function save(searches: PathSearch[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ day: today(), searches }));
  } catch {
    // Private mode or storage full: the path just isn't kept.
  }
}

/** Record a search (moving it to the end if it was already there). */
export function addSearch(query: string): PathSearch[] {
  const searches = loadPath();
  const existing = searches.findIndex((s) => s.query === query);
  const entry = existing >= 0 ? searches.splice(existing, 1)[0]! : { query, at: Date.now(), pages: [] };
  entry.at = Date.now();
  searches.push(entry);
  save(searches.slice(-12));
  return loadPath();
}

export function addPage(query: string, page: PathPage): PathSearch[] {
  const searches = loadPath();
  const s = searches.find((x) => x.query === query);
  if (s && !s.pages.some((p) => p.url === page.url)) {
    s.pages.push(page);
    save(searches);
  }
  return loadPath();
}

export function clearPath(): void {
  save([]);
}
