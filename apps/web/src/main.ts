import { fold, type Read, type Result, type SearchOutcome } from '@searchbr/core';
import { loadCrawl, openIndex, source, type CrawlSummary } from './engine.ts';
import { addPage, addSearch, loadPath, type PathSearch } from './path.ts';

const card = document.getElementById('card')!;
const trail = document.getElementById('trail')!;
const robot = document.getElementById('robot')!;
const newBtn = document.getElementById('new')!;

const IN_MAC_APP = Boolean((window as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers?.searchbr);
if (IN_MAC_APP) {
  document.documentElement.classList.add('mac-app');
  document.body.classList.add('mac-app');
}

const EXAMPLES = ['previsão do tempo', 'concurso público edital', 'como funciona o sus', 'vestibular 2027', 'bolsa de pesquisa'];
const nf = new Intl.NumberFormat('pt-BR');
const ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg>`;
const FIELD_NAME = { title: 'no título', headings: 'nos subtítulos', body: 'no texto', anchor: 'em links de outros sites' } as const;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1).replace('.', ',')} KB`);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\d*\./, '');
  } catch {
    return url;
  }
}

/** A stable muted color per site, for the monogram. */
function siteColor(host: string): string {
  let h = 0;
  for (const ch of host) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 45% 34%)`;
}

function fav(url: string, size = 18): string {
  const host = hostOf(url);
  return `<span class="fav" style="background:${siteColor(host)};width:${size}px;height:${size}px">${esc(host[0]?.toUpperCase() ?? '?')}</span>`;
}

/** Wrap the query words in <mark>, comparing folded forms (accents and case don't matter). */
function highlight(text: string, terms: readonly string[]): string {
  const set = new Set(terms);
  return text
    .split(/([\p{L}\p{N}]+)/u)
    .map((part, i) => (i % 2 === 1 && set.has(fold(part)) ? `<mark>${esc(part)}</mark>` : esc(part)))
    .join('');
}

// ---------------------------------------------------------------- sidebar

function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function renderTrail(searches: PathSearch[], current: string | null): void {
  trail.innerHTML = searches
    .map(
      (s) => `<div class="node ${s.query === current ? 'on' : ''}"><button class="glass cap ${s.query === current ? 'hi' : ''}" data-q="${esc(s.query)}" type="button">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" opacity=".7"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg>
        <span class="q">${esc(s.query)}</span><span class="t">${timeOf(s.at)}</span></button></div>` +
        s.pages.map((p) => `<div class="leaf"><a href="${esc(p.url)}" target="_blank" rel="noopener">${fav(p.url, 16)}<span>${esc(p.title)}</span></a></div>`).join(''),
    )
    .join('');
}

trail.addEventListener('click', (e) => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-q]');
  if (button) go(button.dataset.q!);
});
newBtn.addEventListener('click', () => go(''));

function renderRobot(crawl: CrawlSummary | null, docs: number | null, sites: number | null): void {
  const when = crawl?.finishedAt ? new Date(crawl.finishedAt).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short' }) : '—';
  robot.innerHTML = `<div class="row"><b>Robô</b><span class="dim">última leitura ${esc(when)}</span></div>
    <div style="margin-top:3px">${docs !== null ? `${nf.format(docs)} páginas` : '…'} <span class="dim">de ${sites !== null ? nf.format(sites) : '…'} sites públicos</span></div>
    <div class="bar"><i style="width:100%"></i></div>`;
}

// ---------------------------------------------------------------- home

function homeView(crawl: CrawlSummary | null, docs: number | null, sites: number | null): void {
  const recent = crawl?.recent ?? [];
  const rows: string[] = [];
  for (let i = 0; i < Math.max(recent.length, 1) && rows.length < 120; i++) {
    const r = recent[i % Math.max(recent.length, 1)];
    if (!r) break;
    const u = new URL(r.url);
    const time = new Date(r.at).toLocaleTimeString('pt-BR');
    rows.push(`<div><span class="tm ${i % 9 === 0 ? 'hl' : ''}">${time}</span><span class="u">${esc(u.hostname.replace(/^www\./, '') + u.pathname)}</span></div>`);
  }
  card.innerHTML = `<div class="feed" aria-hidden="true">${rows.join('')}</div>
    <div class="home">
      <div class="word">search<b>br</b></div>
      <form class="glass cap search" id="form">${ICON}<input id="q" name="q" autocomplete="off" spellcheck="false" placeholder="Pesquise na web pública brasileira" aria-label="Buscar" /><span class="kbd">⌘K</span></form>
      <div class="chips">${EXAMPLES.map((q) => `<button class="glass cap" type="button" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    </div>
    <div class="glass cap pill">Atrás do vidro: as últimas páginas que o robô leu · ${docs !== null ? nf.format(docs) : '…'} páginas de ${sites !== null ? nf.format(sites) : '…'} sites · nenhuma busca sai do seu aparelho</div>`;
  bindForm();
  card.querySelector('.chips')!.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-q]');
    if (b) go(b.dataset.q!);
  });
  (document.getElementById('q') as HTMLInputElement).focus();
}

function bindForm(): void {
  const form = document.getElementById('form') as HTMLFormElement;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    go((document.getElementById('q') as HTMLInputElement).value);
  });
}

// ---------------------------------------------------------------- results

let lastOutcome: SearchOutcome | null = null;
let openedIndexBytes = 0;
let firstSearch = true;

function resultsView(out: SearchOutcome, ms: number): void {
  lastOutcome = out;
  const totalMB = Object.values(manifestFiles).reduce((a, f) => a + f.bytes, 0) / 1024 / 1024;
  const opening = firstSearch && openedIndexBytes > 0 ? ` (mais ${kb(openedIndexBytes)} uma vez, para abrir o índice)` : '';
  firstSearch = false;
  const top = out.results[0]?.score ?? 1;
  const list = out.results.length
    ? out.results
        .map(
          (r, i) => `<article class="result">
        <div class="site">${fav(r.url)}${esc(hostOf(r.url))}</div>
        <a class="title" href="${esc(r.url)}" target="_blank" rel="noopener" data-i="${i}">${highlight(r.title, out.terms)}</a>
        <div class="snip">${highlight(r.snippet, out.terms)}</div>
        <button class="why-btn" type="button" data-why="${i}"><i><b style="width:${Math.round((r.words / top) * 100)}%"></b><b class="l" style="width:${Math.round((r.links / top) * 100)}%"></b></i>Por que aqui?</button>
      </article>`,
        )
        .join('')
    : `<p class="empty">Nada encontrado para “${esc(out.query)}”.${out.missing.length ? ` Estas palavras não aparecem em nenhuma página do índice: ${out.missing.map((m) => `<b>${esc(m)}</b>`).join(', ')}.` : ''}<br><br>O índice tem só páginas públicas de governo, justiça, universidades e ONGs.</p>`;
  card.innerHTML = `<form class="glass cap search top-search" id="form">${ICON}<input id="q" name="q" autocomplete="off" spellcheck="false" value="${esc(out.query)}" aria-label="Buscar" /><span class="kbd">⌘K</span></form>
    <div class="results" id="results">
      <div class="byteline">${IN_MAC_APP ? 'Este Mac respondeu sozinho, sem internet' : 'Seu navegador respondeu sozinho'}: leu <b>${kb(out.bytes)}</b> em <b>${out.reads.length}</b> pedidos de um índice de ${totalMB.toFixed(0)} MB${opening}, em ${ms} ms · ${nf.format(out.matched)} páginas têm essas palavras${IN_MAC_APP ? '' : ' · sem servidor de busca'}</div>
      ${list}
    </div>`;
  bindForm();
  const results = document.getElementById('results')!;
  results.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const why = target.closest<HTMLButtonElement>('button[data-why]');
    if (why) {
      togglePopover(why, Number(why.dataset.why));
      return;
    }
    const link = target.closest<HTMLAnchorElement>('a[data-i]');
    if (link) {
      const r = out.results[Number(link.dataset.i)]!;
      renderTrail(addPage(out.query, { url: r.url, title: r.title }), out.query);
    }
  });
  results.addEventListener('scroll', closePopover);
}

// ---------------------------------------------------------------- "Por que aqui?" popover

let pop: HTMLElement | null = null;

function closePopover(): void {
  pop?.remove();
  pop = null;
  document.querySelectorAll('.why-btn.on').forEach((b) => b.classList.remove('on', 'glass', 'hi'));
}

function reasonHtml(r: Result, rank: number): string {
  const wordsTotal = r.why.reduce((a, t) => a + t.score, 0);
  const total = wordsTotal + r.links || 1;
  const pct = (x: number) => Math.round((x / total) * 100);
  const docs = manifestDocs ?? 0;
  const where = (f: { field: keyof typeof FIELD_NAME; tf: number }) =>
    f.field === 'anchor' ? `em links de ${f.tf} ${f.tf === 1 ? 'outro site' : 'outros sites'}` : `${FIELD_NAME[f.field]} ${f.tf}×`;
  const words = r.why
    .map(
      (t) => `<div class="w"><div class="h"><b>“${esc(t.term)}”</b><span>${pct(t.score)}%</span></div>
        <div class="track"><i style="width:${pct(t.score)}%;background:var(--words)"></i></div>
        <div class="d">${esc(t.fields.map(where).join(', '))} · aparece em ${nf.format(t.df)} de ${nf.format(docs)} páginas${t.df < docs / 100 ? ' (palavra rara: vale mais)' : ''}</div></div>`,
    )
    .join('');
  const linked =
    r.linkingPages > 0
      ? `${nf.format(r.linkingPages)} ${r.linkingPages === 1 ? 'página' : 'páginas'} de ${nf.format(r.linkingSites)} ${r.linkingSites === 1 ? 'outro site apontam' : 'outros sites apontam'} para cá`
      : 'nenhum outro site aponta para cá (só links do próprio site)';
  return `<div class="head"><b>Por que em ${rank}º?</b><span class="glass cap seg"><button class="on" data-tab="why" type="button">Motivo</button><button data-tab="reads" type="button">O que foi lido</button></span></div>
    <div class="tab-why">
      <div class="mix"><i style="width:${pct(wordsTotal)}%;background:var(--words)"></i><i style="width:${pct(r.links)}%;background:var(--links)"></i></div>
      <div class="legend"><span style="--c:var(--words)">Palavras ${pct(wordsTotal)}%</span><span style="--c:var(--links)">Links ${pct(r.links)}%</span></div>
      <div class="part">Palavras</div>
      <div class="dim" style="margin-top:6px;font-size:12px">No título vale 3×, em subtítulo 2×, em links de outros sites 2×; quanto mais rara a palavra no índice, mais pesa.</div>
      ${words}
      <div class="part">Links</div>
      <div class="w"><div class="h"><b>Força dos links</b><span>${Math.round(r.linkRank * 100)} de 100</span></div>
        <div class="track"><i style="width:${Math.round(r.linkRank * 100)}%;background:var(--links)"></i></div>
        <div class="d">${linked}. Uma página citada por muitas outras sobe um pouco; as palavras continuam decidindo quem entra na lista.</div></div>
      <div class="soon"><span><i style="background:var(--meaning)"></i>Sentido (mesmo sem as palavras exatas): chega numa próxima etapa</span></div>
    </div>
    <div class="tab-reads" hidden>${readsHtml(lastOutcome?.reads ?? [])}</div>
    <div class="actions"><a class="primary" href="${esc(r.url)}" target="_blank" rel="noopener" data-open>Abrir site</a></div>`;
}

function readsHtml(reads: readonly Read[]): string {
  return `<div class="dim" style="margin-top:10px;font-size:12px">Cada linha é um pedaço do índice que este aparelho baixou para responder. Nada mais saiu daqui.</div>
    <div class="reads">${reads.map((r) => `<div><span class="f">${esc(r.file)}</span><span>${esc(r.why)}</span><span>${kb(r.length)}</span></div>`).join('')}</div>`;
}

function togglePopover(button: HTMLButtonElement, i: number): void {
  const wasOpen = button.classList.contains('on');
  closePopover();
  if (wasOpen || !lastOutcome) return;
  const r = lastOutcome.results[i]!;
  button.classList.add('on', 'glass', 'hi');
  pop = document.createElement('div');
  pop.className = 'glass pop';
  pop.innerHTML = reasonHtml(r, i + 1);
  card.appendChild(pop);
  const b = button.getBoundingClientRect();
  const c = card.getBoundingClientRect();
  const left = Math.max(12, Math.min(b.right - c.left - pop.offsetWidth, c.width - pop.offsetWidth - 12));
  let top = b.bottom - c.top + 10;
  if (top + pop.offsetHeight > c.height - 12) top = Math.max(12, b.top - c.top - pop.offsetHeight - 10);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.addEventListener('click', (e) => {
    const tab = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
    if (tab && pop) {
      pop.querySelectorAll('button[data-tab]').forEach((x) => x.classList.toggle('on', x === tab));
      (pop.querySelector('.tab-why') as HTMLElement).hidden = tab.dataset.tab !== 'why';
      (pop.querySelector('.tab-reads') as HTMLElement).hidden = tab.dataset.tab !== 'reads';
    }
    if ((e.target as HTMLElement).closest('a[data-open]') && lastOutcome) renderTrail(addPage(lastOutcome.query, { url: r.url, title: r.title }), lastOutcome.query);
  });
}

document.addEventListener('click', (e) => {
  if (pop && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('.why-btn')) closePopover();
});

// ---------------------------------------------------------------- navigation

let manifestDocs: number | null = null;
let manifestSites: number | null = null;
let manifestFiles: Record<string, { bytes: number }> = {};
let crawl: CrawlSummary | null = null;

function go(query: string): void {
  const q = query.trim();
  const hash = q ? `#q=${encodeURIComponent(q)}` : '#';
  if (location.hash === hash || (!q && (location.hash === '' || location.hash === '#'))) void route();
  else location.hash = hash;
}

async function route(): Promise<void> {
  closePopover();
  const q = new URLSearchParams(location.hash.slice(1)).get('q')?.trim() ?? '';
  if (!q) {
    renderTrail(loadPath(), null);
    homeView(crawl, manifestDocs, manifestSites);
    return;
  }
  renderTrail(addSearch(q), q);
  try {
    const index = await openIndex();
    manifestDocs = index.manifest.docs;
    manifestSites = index.manifest.sites;
    manifestFiles = index.manifest.files;
    openedIndexBytes = index.manifest.files['lex.bin'].bytes + index.manifest.files['rank.bin'].bytes;
    const started = performance.now();
    const out = await index.search(q);
    resultsView(out, Math.round(performance.now() - started));
  } catch (error) {
    card.innerHTML = `<div class="results"><p class="empty">Não consegui abrir o índice (${esc(String(error))}). Tente de novo em instantes.</p></div>`;
  }
}

window.addEventListener('hashchange', () => void route());
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    const input = document.getElementById('q') as HTMLInputElement | null;
    if (input) {
      input.focus();
      input.select();
    }
  } else if (e.key === 'Escape') {
    closePopover();
  }
});

async function start(): Promise<void> {
  renderRobot(null, null, null);
  await route();
  const [index, summary] = await Promise.all([openIndex().catch(() => null), loadCrawl()]);
  crawl = summary;
  if (index) {
    manifestDocs = index.manifest.docs;
    manifestSites = index.manifest.sites;
    manifestFiles = index.manifest.files;
    openedIndexBytes = index.manifest.files['lex.bin'].bytes + index.manifest.files['rank.bin'].bytes;
  }
  renderRobot(crawl, manifestDocs, manifestSites);
  if (!location.hash.includes('q=')) homeView(crawl, manifestDocs, manifestSites);
  if (source.rangesIgnored) console.warn('This server ignores Range requests: every read downloads the whole file.');
}

void start();
