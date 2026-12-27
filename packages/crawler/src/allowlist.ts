/**
 * Which hosts the crawler may visit. Everything not listed here is out, and that is the point: no `com.br`, no
 * company sites, no people search. A host is in when it ends (on a dot boundary) with one of the public suffixes
 * below or with one of the hand-checked institution domains.
 */

/** Second-level .br domains run by public bodies, universities and non-profits (registro.br categories). */
export const PUBLIC_SUFFIXES = ['gov.br', 'leg.br', 'jus.br', 'mp.br', 'def.br', 'edu.br', 'org.br', 'blog.br', 'wiki.br', 'ong.br'] as const;

/**
 * Public universities and research institutes that use a bare `.br` domain instead of `edu.br`/`gov.br`.
 * Each was checked by hand. State-owned companies are left out on purpose, even when they do research.
 */
export const INSTITUTIONS = [
  'usp.br', 'unicamp.br', 'unesp.br', 'unifesp.br', 'ufscar.br', 'ufabc.edu.br',
  'ufmg.br', 'ufjf.br', 'ufv.br', 'ufu.br', 'ufop.edu.br',
  'ufrj.br', 'uff.br', 'uerj.br', 'unirio.br', 'ufrrj.br',
  'ufrgs.br', 'ufsc.br', 'ufpr.br', 'utfpr.edu.br', 'ufsm.br', 'ufpel.edu.br',
  'ufba.br', 'ufpe.br', 'ufc.br', 'ufrn.br', 'ufpb.br', 'ufal.br', 'ufs.br', 'ufma.br', 'ufpi.br',
  'unb.br', 'ufg.br', 'ufms.br', 'ufmt.br',
  'ufpa.br', 'ufam.edu.br', 'ufrr.br', 'unifap.br', 'ufac.br', 'unir.br', 'uft.edu.br',
  'fiocruz.br', 'inpe.br', 'impa.br', 'cbpf.br', 'lncc.br', 'ita.br', 'rnp.br', 'fapesp.br', 'fuvest.br',
] as const;

const BLOCKED_SUFFIXES = ['com.br', 'net.br', 'emp.br', 'ind.br', 'srv.br', 'nom.br'];

/**
 * Systems whose pages are about people, not topics: court case lookups (PJe, e-SAJ, eproc, Projudi and other
 * "consulta" hosts list the parties of a lawsuit by name) and public payroll/transparency portals (servants by name
 * and salary). The information is public, but a search engine that indexes it becomes a people search.
 * Matched against any label of the host, before the public suffix.
 */
const PEOPLE_SYSTEMS = /^(pje\d*|pje-.*|esaj|consultasaj|eproc\d*|projudi|consulta.*|sei|sip|transparencia.*|portaldatransparencia|servidores?)$/;

function endsOnDot(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export interface AllowlistOptions {
  /** Hosts removed on request (seeds/blocked.txt). Matching is by suffix, like the allowlist. */
  blocked?: readonly string[];
  /** Extra hosts for tests or a curated blog list. */
  extra?: readonly string[];
  /** Hand-picked hosts from anywhere in the world (seeds/world.txt): that host only, with or without "www.". */
  curated?: readonly string[];
  /** false leaves only the curated hosts, which is what the world crawl uses. */
  publicBr?: boolean;
}

const withoutWww = (host: string) => host.replace(/^www\./, '');

export function makeAllowlist(options: AllowlistOptions = {}): (host: string) => boolean {
  const blocked = options.blocked ?? [];
  const allowed = [...PUBLIC_SUFFIXES, ...INSTITUTIONS, ...(options.extra ?? [])];
  const curated = new Set((options.curated ?? []).map(withoutWww));
  return (rawHost: string) => {
    const host = rawHost.toLowerCase().replace(/\.$/, '');
    if (!/^[a-z0-9.-]+$/.test(host)) return false; // IDNs arrive punycoded; anything else is not a hostname
    if (blocked.some((s) => endsOnDot(host, s))) return false;
    if (curated.has(withoutWww(host))) return true;
    if (options.publicBr === false) return false;
    if (BLOCKED_SUFFIXES.some((s) => endsOnDot(host, s))) return false;
    if ((PUBLIC_SUFFIXES as readonly string[]).includes(host)) return false; // the bare suffix is not a site
    const suffix = allowed.find((s) => endsOnDot(host, s));
    if (!suffix) return false;
    // Non-profits named "transparencia" (a watchdog NGO) are fine; the rule is about systems run by public bodies.
    const labels = host.slice(0, Math.max(0, host.length - suffix.length - 1)).split('.').filter(Boolean);
    const isOrg = host.endsWith('.org.br') || host.endsWith('.ong.br');
    if (labels.some((l) => PEOPLE_SYSTEMS.test(l) && !(isOrg && l.startsWith('transparencia')))) return false;
    return true;
  };
}

/**
 * The "site" a host belongs to, for the wait between requests: an institution domain from the hand list
 * (every *.ufpr.br host is "ufpr.br"), or the one label in front of a public suffix ("portal.inmet.gov.br" ->
 * "inmet.gov.br"). Hosts of one site usually share servers, so they share one wait.
 */
export function siteOf(rawHost: string, extra: readonly string[] = []): string {
  const host = rawHost.toLowerCase().replace(/\.$/, '');
  const institution = [...INSTITUTIONS, ...extra]
    .filter((s) => host === s || host.endsWith(`.${s}`))
    .sort((a, b) => b.length - a.length)[0];
  if (institution) return institution;
  const labels = host.split('.');
  const suffix = PUBLIC_SUFFIXES.find((s) => host.endsWith(`.${s}`));
  // Outside Brazil the site is the last two labels ("nasa.gov"), or three under "co.uk" and the like.
  const threeLabels = host.endsWith('.br') || /\.(ac|co|com|edu|gov|net|org)\.[a-z]{2}$/.test(host);
  const keep = suffix ? suffix.split('.').length + 1 : threeLabels ? 3 : 2;
  return labels.slice(-keep).join('.');
}
