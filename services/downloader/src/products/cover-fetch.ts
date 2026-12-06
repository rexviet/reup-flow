/**
 * Downloads one Douyin cover for a match candidate. Douyin cover links are signed and
 * expire, so the image is copied into storage when the result arrives.
 *
 * The URL comes from the host worker, so it is still checked: only Douyin's image hosts,
 * no redirect followed, an image content type, at most 2 MB. Every failure answers null:
 * a missing cover leaves the candidate without an image, it never fails the result.
 */

export const MAX_COVER_BYTES = 2 * 1024 * 1024;
export const COVER_TIMEOUT_MS = 15_000;
const DOUYIN_HEADERS = { Referer: 'https://www.douyin.com/', 'User-Agent': 'Mozilla/5.0' };
const IMAGE_DOMAINS = ['douyinpic.com', 'byteimg.com'];

/** Douyin's cover CDNs: a subdomain of one of `IMAGE_DOMAINS`. */
export function isDouyinImageHost(hostname: string): boolean {
  return IMAGE_DOMAINS.some((d) => hostname.endsWith(`.${d}`));
}

export interface CoverFetchOptions {
  /** Replaceable so a test can serve covers from a local server. */
  isAllowedHost?: (hostname: string) => boolean;
  timeoutMs?: number;
}

export type CoverFetcher = (url: string) => Promise<Buffer | null>;

export async function fetchCover(url: string, opts: CoverFetchOptions = {}): Promise<Buffer | null> {
  const allowed = opts.isAllowedHost ?? isDouyinImageHost;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !allowed(u.hostname)) return null;

  const abort = AbortSignal.timeout(opts.timeoutMs ?? COVER_TIMEOUT_MS);
  try {
    const response = await fetch(u, { headers: DOUYIN_HEADERS, redirect: 'manual', signal: abort });
    const type = response.headers.get('content-type') ?? '';
    const declared = Number(response.headers.get('content-length'));
    if (response.status !== 200 || !type.startsWith('image/') || declared > MAX_COVER_BYTES || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_COVER_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return size > 0 ? Buffer.concat(chunks) : null;
  } catch {
    return null;
  }
}
