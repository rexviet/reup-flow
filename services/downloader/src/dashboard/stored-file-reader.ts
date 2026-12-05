import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Env } from '../config/env';
import { RangeNotSatisfiableError, type MediaObject, type MediaReader } from './dashboard.media';

/**
 * Reads back what `Storage.put(key, ...)` wrote, by the same key, on either backend. The
 * outfit tool stores its uploads and outputs through `Storage`, so unlike the review media
 * (read straight from bucket keys) it needs both: the dashboard's signed links and the
 * worker's input route read through this.
 */
export const STORED_FILE_READER = 'STORED_FILE_READER';

/** On S3, `Storage` writes under `S3_KEY_PREFIX`; the bucket reader takes the full key. */
class PrefixedReader implements MediaReader {
  constructor(
    private readonly inner: MediaReader,
    private readonly prefix: string,
  ) {}

  open(key: string, range?: string): Promise<MediaObject | null> {
    return this.inner.open(`${this.prefix}${key}`, range);
  }
}

/** A single `bytes=a-b`, `bytes=a-` or `bytes=-n` range over `size` bytes. */
function parseRange(range: string, size: number): { start: number; end: number } {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m || (m[1] === '' && m[2] === '')) throw new RangeNotSatisfiableError();
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) throw new RangeNotSatisfiableError();
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) throw new RangeNotSatisfiableError();
  return { start, end };
}

/** `DATA_DIR` + key, refusing a key that leaves the directory. */
export class LocalDiskReader implements MediaReader {
  constructor(private readonly root: string) {}

  async open(key: string, range?: string): Promise<MediaObject | null> {
    const path = resolve(this.root, key);
    const rel = relative(resolve(this.root), path);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
    let size: number;
    try {
      const st = await stat(path);
      if (!st.isFile()) return null;
      size = st.size;
    } catch {
      return null;
    }
    if (range === undefined) {
      return { status: 200, body: createReadStream(path), contentLength: size };
    }
    const { start, end } = parseRange(range, size);
    return {
      status: 206,
      body: createReadStream(path, { start, end }),
      contentLength: end - start + 1,
      contentRange: `bytes ${start}-${end}/${size}`,
    };
  }
}

export function createStoredFileReader(env: Env, bucketReader: MediaReader | null): MediaReader {
  if (env.STORAGE_BACKEND === 's3') {
    if (bucketReader === null) throw new Error('STORAGE_BACKEND=s3 but no bucket reader was built');
    return new PrefixedReader(bucketReader, env.S3_KEY_PREFIX);
  }
  return new LocalDiskReader(env.DATA_DIR);
}
