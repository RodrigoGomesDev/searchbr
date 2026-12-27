/** URL clean-up so the same page is not queued twice under two spellings. */

export const MAX_URL_LENGTH = 512;

/** Things that are never HTML pages; skipped without a request. */
const NOT_HTML = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv|txt|xml|json|zip|rar|7z|gz|tgz|bz2|jpe?g|png|gif|webp|svg|ico|bmp|tiff?|mp[34]|m4a|wav|ogg|avi|mov|mkv|webm|wmv|flv|exe|msi|dmg|apk|iso|css|js|woff2?|ttf|eot)$/i;

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|_ga)$/i;

/** Resolve `href` against `base` and normalize; null when it is not a crawlable http(s) URL. */
export function normalizeUrl(href: string, base?: string | URL): string | null {
  let url: URL;
  try {
    url = new URL(href.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) url.port = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  if ([...url.searchParams.keys()].length === 0) url.search = '';
  const out = url.toString();
  return out.length <= MAX_URL_LENGTH ? out : null;
}

export function looksLikeHtml(url: string): boolean {
  return !NOT_HTML.test(new URL(url).pathname);
}

/** The part robots.txt rules are matched against: path plus query. */
export function robotsPath(url: string): string {
  const u = new URL(url);
  return u.pathname + u.search;
}

/** Path prefixes of languages the index does not serve: it answers in Portuguese and English. */
const OTHER_LANGUAGE = /^\/(ar|bg|bn|ca|cs|da|de|el|es|fa|fi|fr|he|hi|hr|hu|it|ja|ko|lt|lv|ms|nl|pl|ro|ru|sk|sl|sr|sv|sw|th|tr|uk|ur|vi|zh)([-_][a-z]{2,4})?(\/|$)/i;

/** Pages that are not reading matter, or are about a person who has an account or writes there. */
const NOT_CONTENT = /\/(login|log-in|signin|sign-in|signup|sign-up|register|account|cart|checkout|search|busca|author|authors|autor|autores|people|profile|profiles|user|users|member|members|print|share)(\/|$)/i;

/** What the world crawl follows: plain addresses of pages to read. */
export function worthReading(url: string): boolean {
  const u = new URL(url);
  return u.search === '' && !OTHER_LANGUAGE.test(u.pathname) && !NOT_CONTENT.test(u.pathname);
}
