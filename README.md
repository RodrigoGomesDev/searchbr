# searchbr

A search engine for the Brazilian public web, written from scratch. The crawler, the index and the ranking are
all ours, and there is no search server: your browser downloads only the few kilobytes of the index that a query
needs and works out the answer itself. Every result says why it is there.

Status: just started. Nothing is online yet.

## What is in here so far

- `packages/core`: the parts shared by the crawler, the index builder and the browser. No I/O.
  - `tokenize`: how text becomes words (accents and case folded, split on anything that is not a letter or a digit).
  - `robots`: a robots.txt reader written from RFC 9309, tested against the RFC's own examples.
- `packages/crawler`: the polite crawler. A queue in SQLite that survives restarts, robots.txt per host, a
  5-second wait per site, a 2 MB cap per page, HTML only, raw pages saved as compressed WARC files on your disk
  (never pushed). Stops by itself when free disk drops under 15 GB.

  ```sh
  pnpm crawl --seeds seeds/br.txt --budget 5000   # Ctrl-C stops cleanly; running it again continues
  pnpm crawl:stats
  ```
- `packages/build`: turns the crawled pages into the index. Its own HTML-to-text (title, headings, body; menus and
  footers dropped), a filter that removes e-mails, phone numbers and CPF/CNPJ numbers before anything is stored,
  up to four sentences kept per page (no full copy of anyone's page), and the index files.

  ```sh
  pnpm index:build                          # reads ~/.cache/searchbr, writes dist/idx
  pnpm query "vestibular unicamp" --explain # same engine the browser will use, reading by byte ranges
  ```
- `design/layout.html`: the picked layout (static prototype). Colors and wordmark are not final.

## Rules the project keeps

- Polite crawler: robots.txt is obeyed, one request per site every 5 seconds at most, and a site can ask to be removed.
- Public bodies, universities and non-profits only (`gov.br`, `edu.br`, `org.br` and similar). No `com.br`, no
  company sites, no people search.
- Snippets never show e-mail addresses, phone numbers or CPF/CNPJ-shaped numbers.
- Searches are never logged. This is not an API: there is no JSON endpoint and no bulk export.

## Develop

Node 26 and pnpm 10.

```sh
pnpm install
pnpm check   # lint, typecheck, tests
```

## License

MIT
