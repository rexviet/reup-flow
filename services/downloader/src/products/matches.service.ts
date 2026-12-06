import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DashboardMediaService } from '../dashboard/dashboard.media';
import { DB } from '../db/db.module';
import * as repo from '../db/product-matches.repository';
import type { ProductMatch, ProductMatchCandidate } from '../db/product-matches.repository';
import * as schema from '../db/schema';
import { mapParserError } from '../parser/map-parser-error';
import { STORAGE } from '../storage/storage.module';
import type { Storage } from '../storage/storage.interface';
import { VideosService } from '../videos/videos.service';
import type { CoverFetcher } from './cover-fetch';
import type { CreateMatchBody, MatchResultBody } from './products.schemas';

const log = new Logger('ProductMatches');

export const COVER_FETCHER = 'PRODUCT_COVER_FETCHER';
/** Long enough for keywords, three Douyin queries with pauses, crops and SigLIP on a Mac. */
export const MATCH_LEASE_SECONDS = 600;
export const MATCH_MAX_ATTEMPTS = 3;
const COVER_CONCURRENCY = 6;

const douyinUrl = (awemeId: string) => `https://www.douyin.com/video/${awemeId}`;
/**
 * Under a fresh id for each result call: a late or repeated call for the same request (a
 * worker that retried, one whose lease ran out, or two calls under the same claim) writes and
 * removes only its own objects, never the covers of the result that was accepted.
 */
const coverKey = (matchId: string, upload: string, awemeId: string) =>
  `product-covers/${matchId}/${upload}/${awemeId}.jpg`;

export function matchView(m: ProductMatch) {
  return {
    id: m.id,
    item_id: m.itemId,
    shop_id: m.shopId,
    product: m.product,
    state: m.state,
    attempts: m.attempts,
    error: m.error,
    queries: m.queries,
    tokens: m.tokens,
    crop: m.crop,
    collection_id: m.collectionId,
    created_at: m.createdAt.toISOString(),
    updated_at: m.updatedAt.toISOString(),
  };
}

function candidateView(c: ProductMatchCandidate, cover: { url: string; expires_at: string } | undefined) {
  return {
    aweme_id: c.awemeId,
    rank: c.rank,
    score: c.score,
    text_tier: c.textTier,
    image_score: c.imageScore,
    matched_tokens: c.matchedTokens,
    desc: c.desc,
    duration_s: c.durationS,
    likes: c.likes,
    author: c.author,
    query: c.query,
    url: douyinUrl(c.awemeId),
    cover_url: cover?.url ?? null,
    cover_expires_at: cover?.expires_at ?? null,
    approved_at: c.approvedAt?.toISOString() ?? null,
  };
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Match requests: created from the product page, claimed and answered by the host worker
 * over `/internal`, approved by a person into the product's own collection.
 */
@Injectable()
export class MatchesService {
  constructor(
    @Inject(DB) private readonly db: NodePgDatabase<typeof schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(STORAGE) private readonly storage: Storage,
    @Inject(COVER_FETCHER) private readonly fetchCover: CoverFetcher,
    private readonly media: DashboardMediaService,
    private readonly videos: VideosService,
  ) {}

  async create(body: CreateMatchBody) {
    const product: Record<string, unknown> = {
      name: body.name,
      category: body.category ?? null,
      price: body.price ?? null,
      image_url: body.image_url,
      link: body.link ?? null,
    };
    const m = await repo.createMatch(this.db, { itemId: body.item_id, shopId: body.shop_id ?? null, product });
    return matchView(m);
  }

  async list(itemId: string | undefined, limit: number) {
    const rows = await repo.listMatches(this.db, itemId, limit);
    return { items: rows.map(matchView) };
  }

  async get(id: string) {
    const m = await repo.getMatch(this.db, id);
    if (!m) throw new NotFoundException(`match ${id} not found`);
    const candidates = await repo.listCandidates(this.db, id);
    const covers = this.coverLinks(candidates.filter((c) => c.coverKey !== null).map((c) => c.awemeId));
    return { ...matchView(m), candidates: candidates.map((c) => candidateView(c, covers.get(c.awemeId))) };
  }

  /** Signed cover links; none when media is not configured (the page shows no image). */
  private coverLinks(awemeIds: string[]): Map<string, { url: string; expires_at: string }> {
    if (awemeIds.length === 0) return new Map();
    try {
      const { links } = this.media.batchLinks(awemeIds, ['product_cover']);
      return new Map(links.map((l) => [l.aweme_id, { url: l.url, expires_at: l.expires_at }]));
    } catch (err) {
      if (err instanceof HttpException) return new Map();
      throw err;
    }
  }

  async claim() {
    const m = await repo.claimNextMatch(this.db, { leaseSeconds: MATCH_LEASE_SECONDS, maxAttempts: MATCH_MAX_ATTEMPTS });
    if (!m) return { match: null };
    return {
      match: {
        id: m.id,
        claim: m.claim,
        item_id: m.itemId,
        shop_id: m.shopId,
        product: m.product,
        attempts: m.attempts,
        lease_expires_at: m.leaseExpiresAt?.toISOString() ?? null,
      },
    };
  }

  /**
   * A worker's result. Accepted only from the request's current claim. Covers are
   * copied into storage first (outside any transaction: they are network reads), then
   * the result is stored in one transaction that re-checks the claim; covers of a
   * result refused there are removed again.
   */
  async result(id: string, body: MatchResultBody) {
    const m = await repo.getMatch(this.db, id);
    if (!m) throw new NotFoundException(`match ${id} not found`);
    const stale = () => new ConflictException('Claim không còn hiệu lực: yêu cầu đã xong hoặc đã giao cho worker khác.');
    if (!(await repo.holdsMatchClaim(this.db, id, body.claim))) throw stale();

    if ('error' in body) {
      if (!(await repo.failMatch(this.db, id, body.claim, body.error))) throw stale();
      return { state: 'failed' as const };
    }

    const upload = randomUUID();
    const keys = await this.saveCovers(id, upload, body.candidates);
    const candidates: repo.CandidateInput[] = body.candidates.map((c, i) => ({
      awemeId: c.aweme_id,
      score: c.score,
      textTier: c.text_tier,
      imageScore: c.image_score,
      matchedTokens: c.matched_tokens,
      coverKey: keys[i] ?? null,
      desc: c.desc,
      durationS: c.duration_s,
      likes: c.likes,
      author: c.author,
      query: c.query,
    }));
    let stored = false;
    try {
      stored = await repo.finishMatch(this.db, id, body.claim, {
        queries: body.queries,
        tokens: body.tokens,
        crop: body.crop,
        candidates,
      });
    } finally {
      if (!stored) await this.discard(id, upload, body.candidates.filter((_, i) => keys[i]).map((c) => c.aweme_id));
    }
    if (!stored) throw stale();
    return { state: 'done' as const, candidates: candidates.length, covers: keys.filter((k) => k !== null).length };
  }

  /** Object key of each candidate's saved cover, or null where it could not be saved. */
  private async saveCovers(matchId: string, upload: string, candidates: readonly { aweme_id: string; cover_url: string }[]) {
    if (this.env.STORAGE_BACKEND !== 's3') {
      log.warn('product covers are not saved: STORAGE_BACKEND is not s3');
      return candidates.map(() => null);
    }
    return mapLimited(candidates, COVER_CONCURRENCY, async (c): Promise<string | null> => {
      if (!c.cover_url) return null;
      const image = await this.fetchCover(c.cover_url);
      if (!image) return null;
      try {
        const put = await this.storage.put(coverKey(matchId, upload, c.aweme_id), Readable.from([image]), image.length);
        const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(put.path);
        return match && match[1] === this.env.S3_BUCKET ? match[2]! : null;
      } catch (err) {
        // The error type only: an SDK message can carry the endpoint and key.
        log.warn(`could not save the cover of ${c.aweme_id}: ${(err as Error).name}`);
        return null;
      }
    });
  }

  private async discard(matchId: string, upload: string, awemeIds: string[]): Promise<void> {
    for (const awemeId of awemeIds) {
      try {
        await this.storage.remove(coverKey(matchId, upload, awemeId));
      } catch (err) {
        log.warn(`could not remove the cover of ${awemeId}: ${(err as Error).name}`);
      }
    }
  }

  /**
   * Queues the ticked videos for download and localization, in the product's own
   * collection. One video failing (deleted on Douyin, parser error) is reported for that
   * video and does not stop the others; a video already in the system answers its
   * current status, like the intake form.
   */
  async approve(id: string, awemeIds: string[]) {
    const m = await repo.getMatch(this.db, id);
    if (!m) throw new NotFoundException(`match ${id} not found`);
    if (m.state !== 'done') throw new ConflictException(`Yêu cầu đang ở trạng thái ${m.state}, chưa duyệt được.`);
    const known = new Set((await repo.listCandidates(this.db, id)).map((c) => c.awemeId));
    const unknown = awemeIds.filter((a) => !known.has(a));
    if (unknown.length > 0) throw new BadRequestException([`aweme_ids: not candidates of this match: ${unknown.join(', ')}`]);

    const name = typeof (m.product as { name?: unknown }).name === 'string' ? (m.product as { name: string }).name : '';
    const collectionId = await repo.productCollection(this.db, m.itemId, name);
    await repo.setMatchCollection(this.db, id, collectionId);

    const results: Array<{ aweme_id: string; status?: string; error?: string; http_status?: number }> = [];
    for (const awemeId of awemeIds) {
      try {
        const out = await this.videos.enqueueFromUrl(douyinUrl(awemeId), true, collectionId);
        // Stamped per video, so an unexpected error later in the list keeps what was queued.
        await repo.markApproved(this.db, id, [awemeId]);
        results.push({ aweme_id: awemeId, status: out.status });
      } catch (err) {
        // The same translation as `POST /api/videos`: a parser failure is that video's 503/502.
        const mapped = mapParserError(err);
        if (!(mapped instanceof HttpException)) throw mapped;
        results.push({ aweme_id: awemeId, error: mapped.message, http_status: mapped.getStatus() });
      }
    }
    return { collection_id: collectionId, results };
  }
}
