/**
 * The crawl loop. Many sites at once, one request at a time per site, and a wait between requests to the same site
 * (5 s, or longer if robots.txt asks). Every link goes through the allowlist and robots.txt before it is fetched.
 */

import { isAllowed, parseRobots, policyFor, policyFromResponse, type RobotsPolicy } from '@searchbr/core';
import { extractPageMeta, robotsDirectives } from './html.ts';
import { fetchPage, fetchRobots, type FetchLike } from './fetcher.ts';
import type { Frontier } from './frontier.ts';
import { looksLikeHtml, normalizeUrl, robotsPath } from './url.ts';
import type { WarcWriter } from './warc.ts';

export const PRODUCT_TOKEN = 'searchbr';
export const USER_AGENT = 'searchbr/1.0 (+https://rodrigogomesdev.github.io/searchbr/#/about)';

export type CrawlEvent =
  | { type: 'page'; url: string; host: string; bytes: number; links: number; noindex: boolean }
  | { type: 'robots'; host: string; status: number | 'network-error' }
  | { type: 'denied'; url: string; host: string }
  | { type: 'skipped'; url: string; host: string; reason: string }
  | { type: 'redirect'; url: string; host: string; to: string | null }
  | { type: 'error'; url: string; host: string; status: number | string; willRetry: boolean }
  | { type: 'backoff'; host: string; status: number; untilMs: number }
  | { type: 'stop'; reason: 'budget' | 'disk' | 'signal' | 'done' };

export interface CrawlerOptions {
  frontier: Frontier;
  warc: WarcWriter;
  isHostAllowed: (host: string) => boolean;
  /** Which links are worth queueing (all of them by default). Seeds are not filtered. */
  wantsUrl?: (url: string) => boolean;
  /** Pages to store in this run before stopping. */
  budget: number;
  perHostDelayMs?: number;
  maxParallelHosts?: number;
  timeoutMs?: number;
  maxBytes?: number;
  maxDepth?: number;
  maxRedirectHops?: number;
  robotsTtlMs?: number;
  /** Stop when free disk falls under this many bytes. */
  minFreeBytes?: number;
  freeBytes?: () => number;
  fetch?: FetchLike;
  now?: () => number;
  signal?: AbortSignal;
  onEvent?: (event: CrawlEvent) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class Crawler {
  private readonly o: Required<Omit<CrawlerOptions, 'fetch' | 'signal' | 'onEvent'>> & Pick<CrawlerOptions, 'fetch' | 'signal' | 'onEvent'>;
  private readonly policies = new Map<string, RobotsPolicy>();
  private stored = 0;
  private stopReason: 'budget' | 'disk' | 'signal' | null = null;

  constructor(options: CrawlerOptions) {
    this.o = {
      wantsUrl: () => true,
      perHostDelayMs: 5000,
      maxParallelHosts: 64,
      timeoutMs: 20_000,
      maxBytes: 2 * 1024 * 1024,
      maxDepth: 8,
      maxRedirectHops: 5,
      robotsTtlMs: DAY_MS,
      minFreeBytes: 15 * 1024 ** 3,
      freeBytes: () => Number.POSITIVE_INFINITY,
      now: () => Date.now(),
      ...options,
    };
  }

  /** Queue seed URLs (depth 0). Returns how many were new and allowed. */
  seed(urls: readonly string[]): number {
    let added = 0;
    for (const raw of urls) {
      const url = normalizeUrl(raw);
      if (!url) continue;
      const host = new URL(url).hostname;
      if (!this.o.isHostAllowed(host)) continue;
      if (this.o.frontier.add(url, host, 0, null)) added++;
    }
    return added;
  }

  private emit(event: CrawlEvent): void {
    this.o.onEvent?.(event);
  }

  private shouldStop(): boolean {
    if (this.stopReason) return true;
    if (this.o.signal?.aborted) this.stopReason = 'signal';
    else if (this.stored >= this.o.budget) this.stopReason = 'budget';
    return this.stopReason !== null;
  }

  private checkDisk(): void {
    if (this.o.freeBytes() < this.o.minFreeBytes) this.stopReason = 'disk';
  }

  async run(): Promise<{ stored: number; reason: 'budget' | 'disk' | 'signal' | 'done' }> {
    const inflight = new Map<string, Promise<void>>();
    this.checkDisk();
    for (;;) {
      const stopping = this.shouldStop();
      if (!stopping) {
        // Never start more requests than the budget has room for.
        const free = Math.min(this.o.maxParallelHosts - inflight.size, this.o.budget - this.stored - inflight.size);
        if (free > 0) {
          for (const { host, domain } of this.o.frontier.readyHosts(this.o.now(), free, new Set(inflight.keys()))) {
            const task = this.processHost(host)
              .catch((error: unknown) => this.emit({ type: 'error', url: '', host, status: String(error), willRetry: true }))
              .finally(() => inflight.delete(domain));
            inflight.set(domain, task);
          }
        }
      }
      if (stopping) {
        // Let requests in flight finish, then stop. (Racing them against an already-aborted sleep spun the loop
        // and filled the heap: the first real crawl died that way on Ctrl-C.)
        await Promise.allSettled([...inflight.values()]);
        break;
      }
      if (inflight.size === 0) {
        const wait = this.msUntilNextHost();
        if (wait === null) break; // nothing queued anywhere: the crawl is complete
        await sleep(Math.min(Math.max(wait, 10), 1000), this.o.signal);
        continue;
      }
      await Promise.race([...inflight.values(), sleep(200, this.o.signal)]);
    }
    const reason = this.stopReason ?? 'done';
    this.emit({ type: 'stop', reason });
    return { stored: this.stored, reason };
  }

  private msUntilNextHost(): number | null {
    const t = this.o.frontier.nextReadyAt();
    return t === null ? null : t - this.o.now();
  }

  private delayFor(host: string): number {
    const robotsDelay = this.policies.get(host)?.crawlDelaySeconds;
    return Math.max(this.o.perHostDelayMs, robotsDelay !== undefined ? Math.min(robotsDelay, 120) * 1000 : 0);
  }

  /** Make sure we know the host's robots.txt. Returns false when this turn was spent fetching it. */
  private async ensureRobots(host: string, origin: string): Promise<boolean> {
    const row = this.o.frontier.host(host);
    const fresh = row.robots_fetched_at !== null && this.o.now() - row.robots_fetched_at < this.o.robotsTtlMs;
    if (fresh) {
      if (!this.policies.has(host)) {
        const status = row.robots_status === 'network-error' ? 'network-error' : Number(row.robots_status);
        this.policies.set(host, policyFromResponse(status, row.robots_txt ?? '', PRODUCT_TOKEN));
      }
      return true;
    }
    const { status, body } = await fetchRobots(origin, this.fetchOptions());
    const policy = policyFromResponse(status, body, PRODUCT_TOKEN);
    this.policies.set(host, policy);
    const delay = status === 200 ? policyFor(parseRobots(body), PRODUCT_TOKEN).crawlDelaySeconds : undefined;
    this.o.frontier.saveRobots(host, String(status), body, delay !== undefined ? Math.round(delay * 1000) : null, this.o.now());
    this.o.frontier.setNextAllowed(host, this.o.now() + this.delayFor(host));
    this.emit({ type: 'robots', host, status });
    return false;
  }

  private fetchOptions() {
    return { userAgent: USER_AGENT, timeoutMs: this.o.timeoutMs, maxBytes: this.o.maxBytes, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) };
  }

  private async processHost(host: string): Promise<void> {
    const f = this.o.frontier;
    const item = f.nextUrl(host);
    if (!item) return;
    // The allowlist can get stricter between runs: URLs queued under an older list are dropped, not fetched.
    if (!this.o.isHostAllowed(host)) {
      f.setStatus(item.url, 'skipped', 'host no longer allowed');
      this.emit({ type: 'skipped', url: item.url, host, reason: 'allowlist' });
      return;
    }
    const origin = new URL(item.url).origin;
    if (!(await this.ensureRobots(host, origin))) return;

    // Decisions that need no request: do them now and let the host be picked again right away.
    if (!looksLikeHtml(item.url)) {
      f.setStatus(item.url, 'skipped', 'not html by extension');
      this.emit({ type: 'skipped', url: item.url, host, reason: 'extension' });
      return;
    }
    if (!isAllowed(this.policies.get(host)!, robotsPath(item.url))) {
      f.setStatus(item.url, 'robots_denied');
      this.emit({ type: 'denied', url: item.url, host });
      return;
    }

    const result = await fetchPage(item.url, this.fetchOptions());
    const now = this.o.now();
    f.setNextAllowed(host, now + this.delayFor(host));

    switch (result.kind) {
      case 'page': {
        const header = robotsDirectives(result.headers.get('x-robots-tag') ?? '', PRODUCT_TOKEN);
        const meta = extractPageMeta(result.text, PRODUCT_TOKEN);
        const noindex = header.noindex || meta.noindex;
        const nofollow = header.nofollow || meta.nofollow;
        let linkCount = 0;
        f.transaction(() => {
          if (!noindex) {
            const ptr = this.o.warc.write(item.url, result.status, result.headers, result.body, new Date(now));
            f.recordFetch({ url: item.url, host, at: now, status: result.status, contentType: result.contentType, bytes: result.body.length, sha256: ptr.sha256, warcFile: ptr.file, warcOffset: ptr.offset, warcLength: ptr.length });
            this.stored++;
          }
          f.setStatus(item.url, noindex ? 'noindex' : 'fetched', result.truncated ? 'truncated at size cap' : undefined);
          if (!nofollow) {
            const base = (meta.base && normalizeUrl(meta.base, item.url)) || item.url;
            const targets = new Set<string>();
            for (const href of meta.links) {
              const url = normalizeUrl(href, base);
              if (!url || url === item.url) continue;
              const targetHost = new URL(url).hostname;
              if (!this.o.isHostAllowed(targetHost) || !this.o.wantsUrl(url)) continue;
              targets.add(url);
              if (item.depth + 1 <= this.o.maxDepth) f.add(url, targetHost, item.depth + 1, item.url);
            }
            f.addLinks(item.url, [...targets]);
            linkCount = targets.size;
          }
          f.recordStatus(host, result.status, 0);
        });
        this.emit({ type: 'page', url: item.url, host, bytes: result.body.length, links: linkCount, noindex });
        if (this.stored % 50 === 0) this.checkDisk();
        return;
      }
      case 'redirect': {
        const to = normalizeUrl(result.location, item.url);
        const ok = to !== null && to !== item.url && this.o.isHostAllowed(new URL(to).hostname) && item.hops < this.o.maxRedirectHops;
        f.transaction(() => {
          f.setStatus(item.url, 'redirect', to ?? result.location);
          if (ok) f.add(to, new URL(to).hostname, item.depth, item.url, item.hops + 1);
        });
        this.emit({ type: 'redirect', url: item.url, host, to: ok ? to : null });
        return;
      }
      case 'not-html':
        f.setStatus(item.url, 'skipped', result.contentType);
        this.emit({ type: 'skipped', url: item.url, host, reason: result.contentType });
        return;
      case 'http-error': {
        const status = result.status;
        if (status === 429 || status === 503) {
          const backoffs = f.host(host).backoffs + 1;
          f.recordStatus(host, status, backoffs);
          const wait = backoffs >= 3 ? DAY_MS : this.delayFor(host) * 2 ** backoffs;
          f.setNextAllowed(host, now + wait);
          this.emit({ type: 'backoff', host, status, untilMs: wait });
          const tries = f.bumpTries(item.url);
          if (tries >= 3) f.setStatus(item.url, 'failed', `http ${status}`);
          return;
        }
        f.recordStatus(host, status, f.host(host).backoffs);
        f.setStatus(item.url, 'failed', `http ${status}`);
        this.emit({ type: 'error', url: item.url, host, status, willRetry: false });
        return;
      }
      case 'network-error': {
        const tries = f.bumpTries(item.url);
        const willRetry = tries < 2;
        if (!willRetry) f.setStatus(item.url, 'failed', result.error);
        f.setNextAllowed(host, now + this.delayFor(host) * 2);
        this.emit({ type: 'error', url: item.url, host, status: result.error, willRetry });
        return;
      }
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
