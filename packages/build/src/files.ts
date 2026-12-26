/** Reading the index from disk by byte ranges, the same way the browser will over HTTP. */

import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { IndexFile, RangeSource } from '@searchbr/core';

export class FileSource implements RangeSource {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  read(file: IndexFile, offset: number, length: number): Promise<Uint8Array> {
    const buf = Buffer.alloc(length);
    const fd = openSync(join(this.dir, file), 'r');
    try {
      const n = readSync(fd, buf, 0, length, offset);
      return Promise.resolve(new Uint8Array(buf.buffer, buf.byteOffset, n));
    } finally {
      closeSync(fd);
    }
  }

  readAll(file: IndexFile | 'manifest.json'): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(readFileSync(join(this.dir, file))));
  }
}
