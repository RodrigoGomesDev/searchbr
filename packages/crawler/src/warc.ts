/**
 * Raw pages are kept as WARC/1.1 "response" records (the web-archive standard, ISO 28500), each compressed as its
 * own zstd frame and appended to a file. One frame per record means any page can be read back alone from its
 * (file, offset, length) without touching the rest. Files rotate at about 256 MB. Local only, never pushed.
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const ROTATE_BYTES = 256 * 1024 * 1024;

export interface WarcPointer {
  file: string;
  offset: number;
  length: number;
  sha256: string;
}

export class WarcWriter {
  private file: string;
  private size: number;
  private part = 0;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.file = this.nextFile();
    this.size = 0;
  }

  private nextFile(): string {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    return join(this.dir, `searchbr-${stamp}-${String(this.part++).padStart(4, '0')}.warc.zst`);
  }

  write(url: string, status: number, headers: Headers, body: Uint8Array, at: Date): WarcPointer {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const httpHead = [`HTTP/1.1 ${status}`, ...[...headers].map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n');
    const block = Buffer.concat([Buffer.from(httpHead, 'utf8'), body]);
    const warcHead = [
      'WARC/1.1',
      'WARC-Type: response',
      `WARC-Record-ID: <urn:uuid:${randomUUID()}>`,
      `WARC-Date: ${at.toISOString().replace(/\.\d+Z$/, 'Z')}`,
      `WARC-Target-URI: ${url}`,
      `WARC-Payload-Digest: sha256:${sha256}`,
      'Content-Type: application/http;msgtype=response',
      `Content-Length: ${block.length}`,
      '',
      '',
    ].join('\r\n');
    const record = Buffer.concat([Buffer.from(warcHead, 'utf8'), block, Buffer.from('\r\n\r\n')]);
    const frame = zstdCompressSync(record);
    if (this.size > 0 && this.size + frame.length > ROTATE_BYTES) {
      this.file = this.nextFile();
      this.size = 0;
    }
    const offset = this.size;
    appendFileSync(this.file, frame);
    this.size += frame.length;
    return { file: this.file, offset, length: frame.length, sha256 };
  }

  currentFileSize(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }
}

/** Read one record back: returns the WARC headers, the HTTP head and the body bytes. */
export function readWarcRecord(file: string, offset: number, length: number): { warc: string; http: string; body: Uint8Array } {
  const frame = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, frame, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  const record = zstdDecompressSync(frame);
  const warcEnd = record.indexOf('\r\n\r\n');
  const warc = record.subarray(0, warcEnd).toString('utf8');
  const blockStart = warcEnd + 4;
  const httpEnd = record.indexOf('\r\n\r\n', blockStart);
  const http = record.subarray(blockStart, httpEnd).toString('utf8');
  const contentLength = Number(/Content-Length: (\d+)/.exec(warc)![1]);
  const body = record.subarray(httpEnd + 4, blockStart + contentLength);
  return { warc, http, body: new Uint8Array(body) };
}
