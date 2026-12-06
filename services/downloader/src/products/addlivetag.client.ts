import type { MarketResponse } from './suggestions';

export const ADDLIVETAG_BASE_URL = 'https://data.addlivetag.com';
export const ADDLIVETAG_TIMEOUT_MS = 30_000;

/**
 * A failed addlivetag call. `status` is addlivetag's HTTP status when it answered
 * (429 = quota), 502 for an answer that is not a success, 504 for no answer in time,
 * 503 when no key is configured. `message` is addlivetag's own text, never the key.
 */
export class AddLiveTagError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AddLiveTagError';
  }
}

/** `productInfo` of `product-data.php`. Only the fields used here are named. */
export interface ProductInfo {
  itemId: number | string;
  shopId?: number | string | null;
  productName: string;
  catName?: string | null;
  catPath?: string[] | null;
  price?: number | null;
  sales?: number | null;
  imageUrl?: string | null;
  productLink?: string | null;
  rating?: string | number | null;
  commission?: number | null;
  totalRatePercent?: number | null;
}

export interface MarketParams {
  q: string;
  sort: string;
  limit: number;
}

type ErrorField = 'error' | 'message';

/**
 * addlivetag's data API, called from the server so the key never reaches a browser.
 * The key is sent only as the `X-API-Key` header; no URL built here contains it, and
 * every message is scrubbed of it in case addlivetag ever echoes it back.
 */
export class AddLiveTagClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string | undefined,
    opts: { baseUrl?: string; timeoutMs?: number } = {},
  ) {
    this.baseUrl = opts.baseUrl ?? ADDLIVETAG_BASE_URL;
    this.timeoutMs = opts.timeoutMs ?? ADDLIVETAG_TIMEOUT_MS;
  }

  get configured(): boolean {
    return this.apiKey !== undefined;
  }

  /** `market.php` reports failures in `error` (+ `reason`). */
  async market(params: MarketParams): Promise<MarketResponse> {
    const body = await this.call(
      '/search/market.php',
      { q: params.q, sort: params.sort, limit: String(params.limit) },
      'error',
    );
    if (!Array.isArray(body.products)) throw new AddLiveTagError(502, 'addlivetag market.php answered without products');
    return body as unknown as MarketResponse;
  }

  /** `product-data.php` reports failures in `message`. */
  async productData(itemId: string): Promise<ProductInfo> {
    const body = await this.call('/product-data/product-data.php', { item_id: itemId }, 'message');
    const info = body.productInfo as ProductInfo | undefined;
    if (typeof info !== 'object' || info === null || typeof info.productName !== 'string') {
      throw new AddLiveTagError(502, 'addlivetag product-data.php answered without productInfo');
    }
    return info;
  }

  private async call(path: string, params: Record<string, string>, field: ErrorField): Promise<Record<string, unknown>> {
    if (this.apiKey === undefined) throw new AddLiveTagError(503, 'Chưa đặt ADD_LIVE_TAG_API_KEY.');
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        headers: { 'X-API-Key': this.apiKey, Accept: 'application/json', 'User-Agent': 'reup-flow-downloader/1.0' },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
      text = await response.text();
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new AddLiveTagError(504, `addlivetag did not answer within ${Math.round(this.timeoutMs / 1000)} s`);
      }
      // The type only: an undici error message can carry the URL, and that is all it would add.
      throw new AddLiveTagError(502, `addlivetag unreachable (${name ?? 'error'})`);
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new AddLiveTagError(response.ok ? 502 : response.status, `addlivetag answered HTTP ${response.status}, not JSON`);
    }
    if (!response.ok || body.status !== 'success') {
      throw new AddLiveTagError(response.ok ? 502 : response.status, this.scrub(errorText(body, field, response.status)));
    }
    return body;
  }

  private scrub(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text;
  }
}

function errorText(body: Record<string, unknown>, field: ErrorField, status: number): string {
  const main = typeof body[field] === 'string' ? (body[field] as string) : undefined;
  const reason = field === 'error' && typeof body.reason === 'string' ? body.reason : undefined;
  if (main && reason) return `${main} (${reason})`;
  return main ?? reason ?? `addlivetag answered HTTP ${status} without a message`;
}
