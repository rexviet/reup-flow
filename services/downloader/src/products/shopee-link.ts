/**
 * Shopee product links: which shop and item a link names, following a short link
 * (`s.shopee.vn/...`) to its target first. Only Shopee hosts are ever requested or
 * followed, so a pasted link cannot make the server fetch anything else.
 */

export interface ShopeeItem {
  shopId: string;
  itemId: string;
}

/** A link that names no Shopee product, or a short link that leads nowhere usable. */
export class ShopeeLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShopeeLinkError';
  }
}

const PRODUCT_HOSTS = new Set(['shopee.vn', 'www.shopee.vn', 'm.shopee.vn']);
const SHORT_HOSTS = new Set(['s.shopee.vn', 'shp.ee', 'vn.shp.ee']);
const MAX_HOPS = 5;
const ID = '(\\d{1,20})';
// `<name>-i.<shop>.<item>` and `/product/<shop>/<item>`.
const NAME_PATH = new RegExp(`-i\\.${ID}\\.${ID}$`);
const PRODUCT_PATH = new RegExp(`^/product/${ID}/${ID}/?$`);

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The shop and item of a full Shopee product link; null for anything else. */
export function extractShopeeItem(url: string): ShopeeItem | null {
  const u = parse(url);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || !PRODUCT_HOSTS.has(u.hostname)) return null;
  let path: string;
  try {
    path = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  const m = NAME_PATH.exec(path) ?? PRODUCT_PATH.exec(path);
  return m ? { shopId: m[1]!, itemId: m[2]! } : null;
}

export interface ResolveOptions {
  /** Which hosts count as Shopee short links. Replaceable so a test can serve one. */
  isShortLinkHost?: (host: string) => boolean;
  timeoutMs?: number;
}

/**
 * The product a link names. A full link is read directly; a short link is followed one
 * redirect at a time (never automatically), and every hop must stay on a Shopee host.
 */
export async function resolveShopeeLink(url: string, opts: ResolveOptions = {}): Promise<ShopeeItem> {
  const isShort = opts.isShortLinkHost ?? ((host: string) => SHORT_HOSTS.has(host));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let current = url;
  for (let hop = 0; ; hop++) {
    const item = extractShopeeItem(current);
    if (item) return item;
    const u = parse(current);
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || !isShort(u.host)) {
      throw new ShopeeLinkError('link is not a Shopee product link');
    }
    if (hop >= MAX_HOPS) throw new ShopeeLinkError('short link: too many redirects');
    let location: string | null;
    try {
      const response = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel();
      location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    } catch {
      throw new ShopeeLinkError('short link: Shopee did not answer');
    }
    if (!location) throw new ShopeeLinkError('short link does not lead to a product');
    current = new URL(location, u).toString();
  }
}
