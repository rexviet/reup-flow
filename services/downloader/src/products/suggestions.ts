/**
 * Product suggestions from addlivetag's `market.php`: filter out what is not worth a
 * video, then score the rest. Pure functions, no I/O.
 *
 *   score = log1p(sold30d) × commission_per_order × growth_factor
 *   commission_per_order = price × commissionRate
 *   growth_factor = 1 + 0.2 × min(growth, 3), left out when growth is not trusted
 *
 * `growth` is trusted only after 7 tracked days: the spike saw growth 4.29 on products
 * tracked for 2 days, which is noise, not a trend. Untrusted growth is missing, not 0.
 */

/** One product of `market.php`. Only the fields used here are named. */
export interface MarketProduct {
  itemId: number | string;
  shopId?: number | string | null;
  productName: string;
  shopName?: string | null;
  imageUrl?: string | null;
  productLink?: string | null;
  price: number;
  sold30d?: number | null;
  growth?: number | null;
  daysTracked?: number | null;
  commissionRate?: number | null;
  catId?: number | null;
  rating?: number | null;
}

export interface MarketResponse {
  market?: {
    totalProducts?: number;
    totalShops?: number;
    hhi?: number;
    blueOceanScore?: number;
  };
  last30Days?: { coverage?: number };
  products: MarketProduct[];
}

export interface MarketSummary {
  total_products: number | null;
  total_shops: number | null;
  hhi: number | null;
  blue_ocean_score: number | null;
  coverage: number | null;
}

export interface Suggestion {
  item_id: string;
  shop_id: string | null;
  name: string;
  shop_name: string | null;
  image_url: string | null;
  link: string | null;
  cat_id: number | null;
  rating: number | null;
  price: number;
  sold30d: number;
  /** null when not trusted (fewer than 7 tracked days) or not reported. */
  growth: number | null;
  days_tracked: number | null;
  commission_rate: number;
  commission_per_order: number;
  score: number;
  /** The factors of `score`, so the page can say why a product ranks where it does. */
  score_parts: {
    sales_factor: number;
    commission_per_order: number;
    growth_factor: number | null;
  };
}

export interface SuggestionOptions {
  q: string;
  /** Products cheaper than this are dropped (accessories, spare parts). */
  priceMin: number;
  priceMax?: number;
  limit: number;
}

export const DEFAULT_PRICE_MIN = 100_000;
export const MIN_TRUSTED_DAYS = 7;
export const MAX_GROWTH = 3;
export const GROWTH_WEIGHT = 0.2;

/** Lower-case, no tone marks, `đ` → `d`: how a Vietnamese keyword is compared. */
export function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function words(text: string): string[] {
  return foldVietnamese(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** The words a product name must all contain, in keyword order. */
export function queryTokens(q: string): string[] {
  return words(q);
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const idText = (v: unknown): string | null =>
  (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^\d+$/.test(v)) ? String(v) : null;

export function summarizeMarket(response: MarketResponse): MarketSummary {
  return {
    total_products: finite(response.market?.totalProducts),
    total_shops: finite(response.market?.totalShops),
    hhi: finite(response.market?.hhi),
    blue_ocean_score: finite(response.market?.blueOceanScore),
    coverage: finite(response.last30Days?.coverage),
  };
}

export function scoreProduct(p: MarketProduct): Omit<Suggestion, 'item_id'> & { item_id: string | null } {
  const price = finite(p.price) ?? 0;
  const sold30d = Math.max(0, finite(p.sold30d) ?? 0);
  const rate = Math.max(0, finite(p.commissionRate) ?? 0);
  const days = finite(p.daysTracked);
  const rawGrowth = finite(p.growth);
  const growth = rawGrowth !== null && days !== null && days >= MIN_TRUSTED_DAYS ? rawGrowth : null;
  const commission = price * rate;
  const salesFactor = Math.log1p(sold30d);
  // A negative growth would shrink the score; it is a slowing product, not a reason to bury it.
  const growthFactor = growth === null ? null : 1 + GROWTH_WEIGHT * Math.min(Math.max(growth, 0), MAX_GROWTH);
  return {
    item_id: idText(p.itemId),
    shop_id: idText(p.shopId),
    name: p.productName,
    shop_name: p.shopName ?? null,
    image_url: p.imageUrl ?? null,
    link: p.productLink ?? null,
    cat_id: finite(p.catId),
    rating: finite(p.rating),
    price,
    sold30d,
    growth,
    days_tracked: days,
    commission_rate: rate,
    commission_per_order: commission,
    score: salesFactor * commission * (growthFactor ?? 1),
    score_parts: { sales_factor: salesFactor, commission_per_order: commission, growth_factor: growthFactor },
  };
}

export function scoreSuggestions(
  response: MarketResponse,
  opts: SuggestionOptions,
): { market: MarketSummary; suggestions: Suggestion[] } {
  const tokens = queryTokens(opts.q);
  const suggestions: Suggestion[] = [];
  for (const product of response.products ?? []) {
    if (typeof product?.productName !== 'string') continue;
    const scored = scoreProduct(product);
    if (scored.item_id === null) continue;
    if (scored.price < opts.priceMin) continue;
    if (opts.priceMax !== undefined && scored.price > opts.priceMax) continue;
    const nameWords = new Set(words(product.productName));
    if (!tokens.every((t) => nameWords.has(t))) continue;
    suggestions.push(scored as Suggestion);
  }
  suggestions.sort((a, b) => b.score - a.score);
  return { market: summarizeMarket(response), suggestions: suggestions.slice(0, opts.limit) };
}
