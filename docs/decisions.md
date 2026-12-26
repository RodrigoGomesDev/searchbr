# Decisions

Short records of choices that are not obvious from the code. Newest last.

## 1. Layout picked, identity later (2026-12-26)

Seven prototypes were tried (e-mail client, map, DevTools, an Arc-like browser, plain Mac windows, and two rounds of
sidebars). The pick is `design/layout.html`: a tinted frame, a rounded content card, a glass search capsule on top,
the "Why here?" explanation as a glass popover over the results, a glass filter bar at the bottom, and a sidebar
called "Seu caminho hoje" that shows today's searches with the pages opened from each one, joined by a line. The
path lives only in the browser and is cleared at midnight.

Colors, wordmark and the final look are decided later. Until then the UI uses design tokens (CSS variables) for every
color, radius and blur, so the identity can change without touching the components.

## 2. Name: searchbr (2026-12-26)

`searchbr` is the repo, the package scope, the crawler's user agent and the Pages path. The Portuguese wordmark
"buscabr" was dropped from the prototypes: BuscaBR is already the name of a well-known phonetic name-matching
algorithm, and the project does not do name matching. The real address is `rodrigogomesdev.github.io/searchbr/`;
the UI never shows a domain that does not exist.

## 3. Tokenizer folds with NFKD, not NFD (2026-12-26)

Compatibility decomposition also turns "º", "ª", "²" and ligatures like "ﬁ" into plain letters and digits, so
"1º" and "1o" are the same word. Folding runs twice because decomposing and lowercasing can each undo the other
("ℌ" decomposes to an uppercase "H"; lowercasing "İ" adds a combining dot); property tests check that the result is
a fixed point. Thousands and decimal marks are not interpreted: "1.204" is the two words "1" and "204", the same at
index time and at query time.

## 4. The wait is per site, not per host (2026-12-26)

The first real test crawl showed universities with dozens of subdomains (`prograd.ufpr.br`, `www.bio.ufpr.br`, ...).
Waiting 5 seconds per host would have meant dozens of requests at once to what is usually the same set of servers.
So the 5-second wait is shared by every host of one site: an institution domain from the hand list (`ufpr.br`), or
the one label in front of a public suffix (`ibge.gov.br`). robots.txt is still read per host, as RFC 9309 says. A
429 or 503 from one host slows the whole site down.

## 5. Redirects are queued, not followed (2026-12-26)

A redirect target goes into the queue like any other link, so it passes the allowlist, robots.txt and the wait. Loops
end on their own because a URL is queued only once; chains stop after 5 hops.

## 6. nom.br is out (2026-12-26)

`nom.br` is the category for individual people's domains. The project does not do people search and does not want
pages about individuals in the index, so it was moved from the allowlist to the blocked list.

## 7. Index format v1: simple first, measured (2026-12-26)

Five files read by byte ranges (`lex`, `terms`, `post`, `docs`, `snip`) plus `manifest.json`; the layout is
documented at the top of `packages/core/src/format.ts`. Postings are plain varints for now, and each posting also
stores its length-normalized BM25F weight, so the browser never has to fetch the length of every matching page.

First build, from the first 28,230 pages of the 2026-12-26 crawl (3,088 sites):

| file | size | per page |
| --- | --- | --- |
| post.bin | 48.2 MB | 1.75 KB |
| snip.bin | 15.4 MB | 0.56 KB |
| terms.bin + lex.bin | 2.6 MB | 0.09 KB |
| docs.bin | 0.5 MB | 20 B |
| total | | 2.4 KB |

237k distinct words, 8.2M postings, built in 191 s with 0.9 GB of memory. Four test queries read 16 to 80 KB each.
At 300k pages this would be about 720 MB: under the 1 GB Pages limit, but too close. Milestone 2's bit-packing and
block skipping are where the room comes from.

The personal-data check runs on every stored title and sentence before they are written, and a page whose address
itself looks like personal data is left out (5 of 28,235).

## 8. No court-case lookups, no payroll portals (2026-12-26)

The first crawl reached court case systems (PJe, e-SAJ, eproc, Projudi, "consulta" hosts) and government
transparency portals. Their pages are about people: the parties of a lawsuit, public servants by name and salary.
The information is public, but indexing it would turn this into a people search, which the project rules out. Those
hosts are now refused by the allowlist, so the crawler stops queueing them and the build drops pages already fetched.
NGOs that only have "transparencia" in their name (Transparency International Brazil) stay.

## 9. Publishing: the page on GitHub Pages, the index as a release (2026-12-26)

The index is built on this machine from the crawl, which stays here. Each build is uploaded as a GitHub release
named `index-YYYY-MM-DD`, and the Pages workflow builds the page and puts the newest release's files next to it.
Git keeps only code. GitHub Pages answers byte-range requests, which is all the engine needs from a host. The
engine runs on the page's main thread for now: a query takes under 300 ms, so a worker can wait.

## 10. The Mac app carries its own index (2026-12-26)

The Mac app is the same page inside a WebKit window. Instead of a local web server, the app answers a private
`searchbr://` address itself, byte ranges included, from files inside the app bundle. So the app needs no network
and no open port, and links to results open in the default browser, never inside the app. The app is signed
ad hoc for this machine only; it is not notarized or distributed.
