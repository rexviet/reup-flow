import { z } from 'zod';
import { DEFAULT_PRICE_MIN } from './suggestions';

/**
 * Request shapes of the product routes. Messages are fixed strings or zod's own, which
 * never echo the received value (see `ZodValidationPipe`).
 */

const shopeeId = z.string().regex(/^\d{1,20}$/, 'must be a Shopee id (digits)');
const awemeId = z.string().regex(/^\d{1,32}$/, 'must be a Douyin video id (digits)');
const httpsUrl = z
  .string()
  .max(2000)
  .url()
  .refine((v) => v.startsWith('https://'), { message: 'must be an https URL' });

export const suggestionsQuerySchema = z.object({
  q: z.string().trim().min(1).max(100),
  price_min: z.coerce.number().int().min(0).default(DEFAULT_PRICE_MIN),
  price_max: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SuggestionsQuery = z.infer<typeof suggestionsQuerySchema>;

export const lookupBodySchema = z
  .object({
    url: z.string().trim().min(1).max(2000).optional(),
    item_id: shopeeId.optional(),
  })
  .refine((b) => (b.url === undefined) !== (b.item_id === undefined), {
    message: 'give exactly one of url or item_id',
  });
export type LookupBody = z.infer<typeof lookupBodySchema>;

const SHOPEE_IMAGE_HOSTS = ['cf.shopee.vn'];
const SHOPEE_IMAGE_DOMAINS = ['susercontent.com'];

export function isShopeeImageUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return SHOPEE_IMAGE_HOSTS.includes(host) || SHOPEE_IMAGE_DOMAINS.some((d) => host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/** The product a match searches for: what `lookup` or a suggestion returned. */
export const createMatchBodySchema = z.object({
  item_id: shopeeId,
  shop_id: shopeeId.nullable().optional(),
  name: z.string().trim().min(1).max(500),
  category: z.string().trim().max(300).optional(),
  price: z.number().nonnegative().finite().optional(),
  // The host worker downloads it, so only Shopee's image hosts.
  image_url: httpsUrl.refine(isShopeeImageUrl, { message: 'must be a Shopee image URL' }),
  link: httpsUrl.optional(),
});
export type CreateMatchBody = z.infer<typeof createMatchBodySchema>;

export const matchParamsSchema = z.object({ id: z.string().uuid() });

export const listMatchesQuerySchema = z.object({
  item_id: shopeeId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListMatchesQuery = z.infer<typeof listMatchesQuerySchema>;

export const MAX_APPROVE = 50;
export const approveBodySchema = z.object({
  aweme_ids: z
    .array(awemeId)
    .min(1)
    .max(MAX_APPROVE)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'must not repeat an id' }),
});
export type ApproveBody = z.infer<typeof approveBodySchema>;

/**
 * One candidate exactly as `product-match` emits it (services/product-match pipeline.py:
 * the search fields of `Video`, then `text_tier`, `image_score`, `matched_tokens`, and
 * `score` from rank.py).
 */
export const matcherCandidateSchema = z.object({
  aweme_id: awemeId,
  url: z.string().max(2000),
  cover_url: z.string().max(4000),
  desc: z.string().max(10_000),
  duration_s: z.number().nonnegative().finite().nullable(),
  // The column is a Postgres integer; a bigger count is refused here, not by a 500.
  likes: z.number().int().nonnegative().max(2_147_483_647).nullable(),
  author: z.string().max(500),
  query: z.string().max(500),
  text_tier: z.number().int().min(0).max(2),
  image_score: z.number().finite().nullable(),
  matched_tokens: z.array(z.string().max(200)).max(50),
  score: z.number().finite(),
});
export type MatcherCandidate = z.infer<typeof matcherCandidateSchema>;

export const MAX_CANDIDATES = 300;
const claim = z.string().uuid();

/** A worker's result: the matcher's whole output, or the error it stopped on. */
export const matchResultBodySchema = z.union([
  z.object({
    claim,
    error: z.string().trim().min(1).max(2000),
  }),
  z.object({
    claim,
    queries: z.array(z.string().max(200)).min(1).max(20),
    tokens: z.object({ brand: z.array(z.string().max(200)).max(50), model: z.array(z.string().max(200)).max(50) }),
    crop: z.object({
      query: z.string().max(200).nullable(),
      boxes: z.number().int().nonnegative(),
      top_score: z.number().finite().nullable(),
      fallback: z.boolean(),
    }),
    candidates: z
      .array(matcherCandidateSchema)
      .max(MAX_CANDIDATES)
      .refine((cs) => new Set(cs.map((c) => c.aweme_id)).size === cs.length, {
        message: 'must not repeat a video',
      }),
  }),
]);
export type MatchResultBody = z.infer<typeof matchResultBodySchema>;
