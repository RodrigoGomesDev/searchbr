/**
 * One HTTP GET, with the limits the crawler promises: a timeout, a 2 MB cap (the body is streamed and cut, never
 * buffered whole), HTML only, no automatic redirects (the crawler queues the target instead, so a redirect goes
 * through the allowlist, robots.txt and the per-site wait like any other link).
 */

import { sniffCharset } from './html.ts';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchOptions {
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  fetch?: FetchLike;
}

export type FetchResult =
  | { kind: 'page'; status: number; contentType: string; body: Uint8Array; text: string; truncated: boolean; headers: Headers }
  | { kind: 'redirect'; status: number; location: string }
  | { kind: 'not-html'; status: number; contentType: string }
  | { kind: 'http-error'; status: number; headers: Headers }
  | { kind: 'network-error'; error: string };

const HTML_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;

async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      size += value.length;
    }
  } finally {
    if (truncated) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.length;
  }
  return { bytes, truncated };
}

/** Decode with the header charset, else <meta charset>, else UTF-8; unknown labels fall back to windows-1252. */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const fromHeader = /charset=["']?([^\s;"']+)/i.exec(contentType)?.[1];
  const label = fromHeader ?? sniffCharset(new TextDecoder('windows-1252').decode(bytes.subarray(0, 2048))) ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export async function fetchPage(url: string, options: FetchOptions): Promise<FetchResult> {
  const doFetch = options.fetch ?? ((u, init) => fetch(u, init));
  let response: Response;
  try {
    response = await doFetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: { 'user-agent': options.userAgent, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.5' },
    });
  } catch (error) {
    return { kind: 'network-error', error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }

  const status = response.status;
  if (status >= 300 && status < 400) {
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    return location ? { kind: 'redirect', status, location } : { kind: 'http-error', status, headers: response.headers };
  }
  if (status >= 400 || status < 200) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'http-error', status, headers: response.headers };
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!HTML_TYPES.test(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'not-html', status, contentType };
  }
  try {
    const { bytes, truncated } = await readCapped(response.body, options.maxBytes);
    return { kind: 'page', status, contentType, body: bytes, text: decodeHtml(bytes, contentType), truncated, headers: response.headers };
  } catch (error) {
    return { kind: 'network-error', error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** robots.txt is plain text and small; same limits, any content type. */
export async function fetchRobots(origin: string, options: FetchOptions): Promise<{ status: number | 'network-error'; body: string }> {
  const doFetch = options.fetch ?? ((u, init) => fetch(u, init));
  try {
    // Redirects are followed here (RFC 9309 2.3.1.2 asks for at least five hops); fetch's default limit is 20.
    const response = await doFetch(`${origin}/robots.txt`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: { 'user-agent': options.userAgent },
    });
    if (response.status >= 400) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: '' };
    }
    const { bytes } = await readCapped(response.body, 500 * 1024);
    return { status: response.status, body: new TextDecoder('utf-8').decode(bytes) };
  } catch {
    return { status: 'network-error', body: '' };
  }
}
