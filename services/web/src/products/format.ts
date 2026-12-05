import type { CreateMatchBody, MatchState } from '../api/types';

/** Dots between thousands, as Vietnamese writes them; the same in every runtime (no ICU dependency). */
export function groupThousands(n: number): string {
  const sign = n < 0 ? '-' : '';
  return sign + String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

export function formatVnd(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? '—' : `${groupThousands(n)}đ`;
}

export function formatCount(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? '—' : groupThousands(n);
}

export function formatPercent(rate: number | null | undefined, digits = 1): string {
  return rate === null || rate === undefined || !Number.isFinite(rate) ? '—' : `${(rate * 100).toFixed(digits)}%`;
}

export const MATCH_STATE_LABELS: Record<MatchState, string> = {
  pending: 'Đang chờ worker',
  running: 'Đang tìm',
  done: 'Đã có ứng viên',
  failed: 'Lỗi',
};

export const MATCH_POLL_MS = 3000;

/** What the server shows of a failed request: its status, then its own words (addlivetag's included). */
export function errorText(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : String(err);
  return typeof status === 'number' ? `HTTP ${status}: ${message}` : message;
}

/**
 * The body of `POST /api/products/matches` from what a suggestion, a lookup or an earlier request
 * knows. Nulls are left out (the API takes absent, not null, for the optional fields); a link that
 * is not https is left out too, since the API refuses it and the search does not need it.
 * null when there is no product image: the matcher compares covers against it.
 */
export function matchBody(p: {
  item_id: string;
  shop_id?: string | null;
  name?: string | null;
  category?: string | null;
  price?: number | null;
  image_url?: string | null;
  link?: string | null;
}): CreateMatchBody | null {
  if (!p.image_url || !p.name) return null;
  return {
    item_id: p.item_id,
    ...(p.shop_id ? { shop_id: p.shop_id } : {}),
    name: p.name,
    ...(p.category ? { category: p.category } : {}),
    ...(typeof p.price === 'number' && Number.isFinite(p.price) && p.price >= 0 ? { price: p.price } : {}),
    image_url: p.image_url,
    ...(p.link && p.link.startsWith('https://') ? { link: p.link } : {}),
  };
}
