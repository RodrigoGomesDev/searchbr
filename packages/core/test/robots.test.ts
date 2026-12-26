import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_ROBOTS_BYTES,
  isAllowed,
  normalizePath,
  parseRobots,
  patternMatches,
  policyFor,
  policyFromResponse,
} from '../src/robots.ts';

const allowed = (robotsTxt: string, agent: string, path: string) => isAllowed(policyFor(parseRobots(robotsTxt), agent), path);

// RFC 9309 section 5.1, "Simple Example".
const RFC_EXAMPLE = `User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot

EOF
`;

describe('RFC 9309 section 5.1 example', () => {
  it('"*" group: gifs and /example/ are blocked, /publications/ is open', () => {
    expect(allowed(RFC_EXAMPLE, 'otherbot', '/image.gif')).toBe(false);
    expect(allowed(RFC_EXAMPLE, 'otherbot', '/example/')).toBe(false);
    expect(allowed(RFC_EXAMPLE, 'otherbot', '/example/page.html')).toBe(false);
    expect(allowed(RFC_EXAMPLE, 'otherbot', '/publications/')).toBe(true);
    expect(allowed(RFC_EXAMPLE, 'otherbot', '/anything-else')).toBe(true);
  });

  it('foobot: only the two allowed pages', () => {
    expect(allowed(RFC_EXAMPLE, 'foobot', '/example/page.html')).toBe(true);
    expect(allowed(RFC_EXAMPLE, 'foobot', '/example/allowed.gif')).toBe(true);
    expect(allowed(RFC_EXAMPLE, 'foobot', '/')).toBe(false);
    expect(allowed(RFC_EXAMPLE, 'foobot', '/example/other.html')).toBe(false);
  });

  it('barbot and bazbot share one group and do not inherit "*"', () => {
    for (const bot of ['barbot', 'bazbot']) {
      expect(allowed(RFC_EXAMPLE, bot, '/example/page.html')).toBe(false);
      expect(allowed(RFC_EXAMPLE, bot, '/example/')).toBe(true);
      expect(allowed(RFC_EXAMPLE, bot, '/image.gif')).toBe(true);
    }
  });

  it('quxbot has an empty group: everything is allowed', () => {
    expect(allowed(RFC_EXAMPLE, 'quxbot', '/example/page.html')).toBe(true);
    expect(allowed(RFC_EXAMPLE, 'quxbot', '/image.gif')).toBe(true);
  });

  it('matches the user-agent case-insensitively', () => {
    expect(allowed(RFC_EXAMPLE, 'FooBot', '/')).toBe(false);
  });
});

describe('RFC 9309 section 5.2, longest match', () => {
  const txt = `User-Agent: foobot
Allow: /example/page/
Disallow: /example/page/disallowed.gif
`;
  it('the more specific rule wins', () => {
    expect(allowed(txt, 'foobot', '/example/page/')).toBe(true);
    expect(allowed(txt, 'foobot', '/example/page/disallowed.gif')).toBe(false);
  });

  it('allow wins a tie of equal length', () => {
    const tie = 'User-agent: *\nDisallow: /page\nAllow: /page\n';
    expect(allowed(tie, 'searchbr', '/page')).toBe(true);
  });
});

describe('RFC 9309 section 2.2.3, special characters', () => {
  it('"$" anchors to the end of the path', () => {
    expect(patternMatches('/this/path/exactly$', '/this/path/exactly')).toBe(true);
    expect(patternMatches('/this/path/exactly$', '/this/path/exactly/')).toBe(false);
    expect(patternMatches('/this/path/exactly$', '/this/path/exactly?x=1')).toBe(false);
  });

  it('"*" matches any run of characters, including none', () => {
    expect(patternMatches('/this/*/exactly', '/this/a/exactly')).toBe(true);
    expect(patternMatches('/this/*/exactly', '/this/a/b/exactly/more')).toBe(true);
    expect(patternMatches('/this/*/exactly', '/this//exactly')).toBe(true);
    expect(patternMatches('/this/*/exactly', '/that/a/exactly')).toBe(false);
  });

  it('"*" and "$" together', () => {
    expect(patternMatches('/*.php$', '/index.php')).toBe(true);
    expect(patternMatches('/*.php$', '/index.php?a=1')).toBe(false);
    expect(patternMatches('/*.php$', '/a.php/b.php')).toBe(true);
    expect(patternMatches('/fish*.php', '/fishheads/catfish.php?parameters')).toBe(true);
  });

  it('"#" starts a comment', () => {
    expect(allowed('User-agent: * # all bots\nDisallow: /private # secret\n', 'x', '/private/a')).toBe(false);
  });
});

describe('RFC 9309 section 2.2.2, percent-encoding', () => {
  it('normalizes the RFC table rows to the same form', () => {
    expect(normalizePath('/foo/bar?baz=quz')).toBe('/foo/bar?baz=quz');
    expect(normalizePath('/foo/bar/ツ')).toBe('/foo/bar/%E3%83%84');
    expect(normalizePath('/foo/bar/%E3%83%84')).toBe('/foo/bar/%E3%83%84');
    expect(normalizePath('/foo/bar/%62%61%7A')).toBe('/foo/bar/baz');
  });

  it('keeps reserved escapes and upper-cases their hex', () => {
    expect(normalizePath('/a%2fb')).toBe('/a%2Fb');
    expect(normalizePath('/a%3Fb')).toBe('/a%3Fb');
  });

  it('matches a Unicode rule against an encoded URL and the other way round', () => {
    expect(allowed('User-agent: *\nDisallow: /notícias/\n', 'x', '/not%C3%ADcias/hoje')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /not%c3%adcias/\n', 'x', '/notícias/hoje')).toBe(false);
  });
});

describe('groups and parsing details', () => {
  it('merges groups that name the same agent', () => {
    const txt = 'User-agent: searchbr\nDisallow: /a\n\nUser-agent: other\nDisallow: /\n\nUser-agent: searchbr\nDisallow: /b\n';
    expect(allowed(txt, 'searchbr', '/a')).toBe(false);
    expect(allowed(txt, 'searchbr', '/b')).toBe(false);
    expect(allowed(txt, 'searchbr', '/c')).toBe(true);
  });

  it('uses our own group instead of "*" when there is one', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: searchbr\nDisallow: /private\n';
    expect(allowed(txt, 'searchbr', '/public')).toBe(true);
    expect(allowed(txt, 'searchbr', '/private')).toBe(false);
  });

  it('reads the product token out of a full user-agent value', () => {
    expect(allowed('User-agent: SearchBR/1.0 (+https://x)\nDisallow: /\n', 'searchbr', '/x')).toBe(false);
  });

  it('allows everything with no file content, no groups or an empty disallow', () => {
    expect(allowed('', 'searchbr', '/x')).toBe(true);
    expect(allowed('Disallow: /\n', 'searchbr', '/x')).toBe(true); // rule outside any group
    expect(allowed('User-agent: *\nDisallow:\n', 'searchbr', '/x')).toBe(true);
  });

  it('always allows /robots.txt', () => {
    expect(allowed('User-agent: *\nDisallow: /\n', 'searchbr', '/robots.txt')).toBe(true);
    expect(isAllowed({ kind: 'disallow-all', rules: [] }, '/robots.txt')).toBe(true);
  });

  it('handles CRLF, a BOM, odd casing and spaces', () => {
    const txt = '\uFEFFuser-AGENT :  *\r\nDISALLOW :  /x \r\n';
    expect(allowed(txt, 'searchbr', '/x/y')).toBe(false);
    expect(allowed(txt, 'searchbr', '/y')).toBe(true);
  });

  it('does not end a user-agent run on a sitemap line, and collects sitemaps', () => {
    const txt = 'User-agent: a\nSitemap: https://x.gov.br/sitemap.xml\nUser-agent: searchbr\nDisallow: /z\n';
    const robots = parseRobots(txt);
    expect(robots.sitemaps).toEqual(['https://x.gov.br/sitemap.xml']);
    expect(robots.groups).toHaveLength(1);
    expect(allowed(txt, 'searchbr', '/z')).toBe(false);
  });

  it('reads crawl-delay and takes the largest when groups merge', () => {
    const txt = 'User-agent: *\nCrawl-delay: 2\n\nUser-agent: *\nCrawl-delay: 10\nDisallow: /a\n';
    expect(policyFor(parseRobots(txt), 'searchbr').crawlDelaySeconds).toBe(10);
    expect(policyFor(parseRobots('User-agent: *\nCrawl-delay: soon\n'), 'searchbr').crawlDelaySeconds).toBeUndefined();
  });

  it('stops parsing after 500 KiB', () => {
    const filler = `# ${'x'.repeat(100)}\n`.repeat(Math.ceil(MAX_ROBOTS_BYTES / 100));
    const txt = `User-agent: *\n${filler}Disallow: /late\n`;
    expect(allowed(txt, 'searchbr', '/late')).toBe(true);
  });
});

describe('HTTP status handling (RFC 9309 2.3.1)', () => {
  it('4xx means no restrictions', () => {
    expect(isAllowed(policyFromResponse(404, '', 'searchbr'), '/any')).toBe(true);
    expect(isAllowed(policyFromResponse(403, 'User-agent: *\nDisallow: /', 'searchbr'), '/any')).toBe(true);
  });

  it('5xx or a network failure means everything is disallowed', () => {
    expect(isAllowed(policyFromResponse(503, '', 'searchbr'), '/any')).toBe(false);
    expect(isAllowed(policyFromResponse('network-error', '', 'searchbr'), '/any')).toBe(false);
  });

  it('2xx parses the body', () => {
    expect(isAllowed(policyFromResponse(200, 'User-agent: *\nDisallow: /a', 'searchbr'), '/a')).toBe(false);
  });
});

describe('pattern matching agrees with a regex reference', () => {
  const toRegex = (pattern: string) => {
    const anchored = pattern.endsWith('$');
    const body = (anchored ? pattern.slice(0, -1) : pattern)
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${body}${anchored ? '$' : ''}`, 's');
  };
  const piece = fc.constantFrom('/', 'a', 'b', '.', '?', '=', '*', 'ab');

  it('for random patterns and paths', async () => {
    await fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), fc.boolean(), fc.array(fc.constantFrom('/', 'a', 'b', '.', '?', '='), { maxLength: 12 }), (pieces, anchor, pathChars) => {
        const pattern = `/${pieces.join('')}${anchor ? '$' : ''}`;
        const path = `/${pathChars.join('')}`;
        expect(patternMatches(pattern, path)).toBe(toRegex(pattern).test(path));
      }),
      { numRuns: 2000 },
    );
  });
});
