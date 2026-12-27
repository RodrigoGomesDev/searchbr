# searchbr

A search engine for the Brazilian public web, written from scratch. The crawler, the index and the ranking are
all ours, and there is no search server: your browser downloads only the few kilobytes of the index that a query
needs and works out the answer itself. Every result says why it is there.

Status: first version online, with about 47,000 pages from 4,000 public sites. Ranking uses the words of the page,
the words other sites use when they link to it, and a link rank (PageRank). Meaning comes later.

- On the web (also works on a phone): https://rodrigogomesdev.github.io/searchbr/
- On a Mac: `sh apps/mac/build.sh` builds `searchbr.app` with the index inside and installs it in `~/Applications`.
  The app works with no internet connection.

## Beyond Brazil: the world index

The same engine can also answer about the rest of the world, on your own machine. It adds a hand-picked list of
public reading matter in Portuguese and English (`seeds/world.txt`: reference, science, health, news, technical
documentation and the like) and the intros of Wikipedia's main articles, asked through its public API. It is a
slice of the web, not all of it. This index is built and used locally; the public page above stays Brazilian.

```sh
node packages/crawler/src/cli.ts crawl --world seeds/world.txt --data ~/.cache/searchbr-world --budget 150000 --host-cap 1200
node packages/crawler/src/wikipedia.ts        # intros, into ~/.cache/searchbr-world
pnpm index:build --data ~/.cache/searchbr --data ~/.cache/searchbr-world --world seeds/world.txt --out dist/idx-world
```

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
  pnpm eval --verbose                       # 45 judged queries: how often the right site comes first
  ```

  Ranking: words decide which pages are candidates (BM25F over title, headings, body and the text of links from
  other sites), then a small link-rank part is added (PageRank, links inside one site weigh less). The settings and
  the numbers behind them are in `docs/decisions.md` (11).
- `apps/web`: the search page. It opens the index by byte ranges (`HTTP Range`), runs the query in the page, and
  shows for every result why it is there and which bytes were read. "Seu caminho hoje" keeps the day's searches
  and the pages opened from them, only in this browser, and clears itself at midnight.

  ```sh
  pnpm web:dev     # serves dist/idx through a link in apps/web/public
  ```
- `apps/mac`: a small native window (AppKit + WebKit) around the same page. The index ships inside the app and is
  served through a private `searchbr://` address that answers byte-range requests, so nothing changes in the
  engine. `searchbr --selftest "query" out.png` runs one search inside the app and saves a picture of it.
- `design/layout.html`: the picked layout (static prototype). Colors and wordmark are not final.

## Rules the project keeps

- Polite crawler: robots.txt is obeyed, one request per site every 5 seconds at most, and a site can ask to be removed.
- The published index holds public bodies, universities and non-profits only (`gov.br`, `edu.br`, `org.br` and
  similar). The local world index adds only the hosts written in `seeds/world.txt`. Neither does people search.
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
