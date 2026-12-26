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
