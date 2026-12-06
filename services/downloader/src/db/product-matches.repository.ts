import { and, asc, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import type { Executor } from './executor';
import { collections, productMatchCandidates, productMatches } from './schema';

export type ProductMatch = typeof productMatches.$inferSelect;
export type ProductMatchCandidate = typeof productMatchCandidates.$inferSelect;

export interface ClaimOptions {
  leaseSeconds: number;
  maxAttempts: number;
}

/** One ranked video of a result, its cover already saved (or not). */
export interface CandidateInput {
  awemeId: string;
  score: number;
  textTier: number;
  imageScore: number | null;
  matchedTokens: string[];
  coverKey: string | null;
  desc: string;
  durationS: number | null;
  likes: number | null;
  author: string;
  query: string;
}

/** What the matcher reports, in rank order (best first). */
export interface MatchResult {
  queries: unknown;
  tokens: unknown;
  crop: unknown;
  candidates: CandidateInput[];
}

const OPEN = sql`state IN ('pending','running')`;
/** Postgres caps `error` at 2000 characters; a worker's message is cut, not refused. */
const MAX_ERROR_CHARS = 2000;

/**
 * Opens a request for a product, or answers the one already open for it.
 *
 * The partial unique index `product_matches_one_open_idx` is what makes this safe under
 * two clicks at once: the second insert does nothing, and the following read sees the
 * first one's row (READ COMMITTED). If that row closed in between, the insert is tried
 * again, so the answer is always an open request.
 */
export async function createMatch(
  exec: Executor,
  input: { itemId: string; shopId: string | null; product: Record<string, unknown> },
): Promise<ProductMatch> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [inserted] = await exec
      .insert(productMatches)
      .values({ itemId: input.itemId, shopId: input.shopId, product: input.product })
      .onConflictDoNothing({ target: productMatches.itemId, where: OPEN })
      .returning();
    if (inserted) return inserted;
    const [open] = await exec
      .select()
      .from(productMatches)
      .where(and(eq(productMatches.itemId, input.itemId), OPEN))
      .limit(1);
    if (open) return open;
  }
  throw new Error(`could not open a match request for item ${input.itemId}`);
}

/**
 * Claims the oldest request that is pending or whose worker's lease expired, under a
 * fresh claim id and a lease on the database clock. `FOR UPDATE SKIP LOCKED` is what lets
 * two workers ask at once: the second steps over the row the first locked.
 *
 * `attempts` counts claims, so a worker that dies on a request (and reports nothing) does
 * not get it back forever: once a request has been claimed `maxAttempts` times and its
 * lease ran out again, it is failed here instead of claimed.
 */
export async function claimNextMatch(exec: Executor, opts: ClaimOptions): Promise<ProductMatch | null> {
  const expired = and(eq(productMatches.state, 'running'), lt(productMatches.leaseExpiresAt, sql`now()`));
  const exhausted = exec
    .select({ id: productMatches.id })
    .from(productMatches)
    .where(and(expired, gte(productMatches.attempts, opts.maxAttempts)))
    .for('update', { skipLocked: true });
  await exec
    .update(productMatches)
    .set({
      state: 'failed',
      claim: null,
      leaseExpiresAt: null,
      error: `the match worker did not finish after ${opts.maxAttempts} attempts`,
      updatedAt: sql`now()`,
    })
    .where(inArray(productMatches.id, exhausted));

  const claimable = exec
    .select({ id: productMatches.id })
    .from(productMatches)
    .where(and(lt(productMatches.attempts, opts.maxAttempts), or(eq(productMatches.state, 'pending'), expired)))
    .orderBy(asc(productMatches.createdAt))
    .limit(1)
    .for('update', { skipLocked: true });
  const [claimed] = await exec
    .update(productMatches)
    .set({
      state: 'running',
      claim: sql`gen_random_uuid()`,
      leaseExpiresAt: sql`now() + make_interval(secs => ${opts.leaseSeconds})`,
      attempts: sql`${productMatches.attempts} + 1`,
      error: null,
      updatedAt: sql`now()`,
    })
    .where(inArray(productMatches.id, claimable))
    .returning();
  return claimed ?? null;
}

const holds = (id: string, claim: string) =>
  and(eq(productMatches.id, id), eq(productMatches.claim, claim), eq(productMatches.state, 'running'));

/**
 * Stores a worker's result, only while `claim` is still the request's current claim.
 * Answers false (and stores nothing) otherwise: the lease ran out and the request went
 * to another worker, or this result was already accepted.
 */
export async function finishMatch(exec: Executor, id: string, claim: string, result: MatchResult): Promise<boolean> {
  return exec.transaction(async (tx) => {
    const [closed] = await tx
      .update(productMatches)
      .set({
        state: 'done',
        claim: null,
        leaseExpiresAt: null,
        queries: result.queries,
        tokens: result.tokens,
        crop: result.crop,
        error: null,
        updatedAt: sql`now()`,
      })
      .where(holds(id, claim))
      .returning({ id: productMatches.id });
    if (!closed) return false;
    if (result.candidates.length > 0) {
      await tx.insert(productMatchCandidates).values(
        result.candidates.map((c, i) => ({
          matchId: id,
          awemeId: c.awemeId,
          rank: i + 1,
          score: c.score,
          textTier: c.textTier,
          imageScore: c.imageScore,
          matchedTokens: c.matchedTokens,
          coverKey: c.coverKey,
          desc: c.desc,
          durationS: c.durationS,
          likes: c.likes,
          author: c.author,
          query: c.query,
        })),
      );
    }
    return true;
  });
}

/** Records the worker's error, only while `claim` is current (see `finishMatch`). */
export async function failMatch(exec: Executor, id: string, claim: string, error: string): Promise<boolean> {
  const rows = await exec
    .update(productMatches)
    .set({ state: 'failed', claim: null, leaseExpiresAt: null, error: error.slice(0, MAX_ERROR_CHARS), updatedAt: sql`now()` })
    .where(holds(id, claim))
    .returning({ id: productMatches.id });
  return rows.length > 0;
}

/** Whether `claim` is still the current claim of a running request. */
export async function holdsMatchClaim(exec: Executor, id: string, claim: string): Promise<boolean> {
  const rows = await exec.select({ id: productMatches.id }).from(productMatches).where(holds(id, claim)).limit(1);
  return rows.length > 0;
}

export async function getMatch(exec: Executor, id: string): Promise<ProductMatch | null> {
  const [row] = await exec.select().from(productMatches).where(eq(productMatches.id, id)).limit(1);
  return row ?? null;
}

/** Newest first; one product's requests when `itemId` is given. */
export async function listMatches(exec: Executor, itemId: string | undefined, limit: number): Promise<ProductMatch[]> {
  return exec
    .select()
    .from(productMatches)
    .where(itemId === undefined ? undefined : eq(productMatches.itemId, itemId))
    .orderBy(desc(productMatches.createdAt), desc(productMatches.id))
    .limit(limit);
}

export async function listCandidates(exec: Executor, matchId: string): Promise<ProductMatchCandidate[]> {
  return exec
    .select()
    .from(productMatchCandidates)
    .where(eq(productMatchCandidates.matchId, matchId))
    .orderBy(asc(productMatchCandidates.rank));
}

export const PRODUCT_COLLECTION_NAME_CHARS = 120;

/**
 * The product's own collection (`kind = 'product'`, `external_id` = Shopee item id),
 * created on first use. Insert-or-nothing then read back, like the channel and 合集
 * collections, so two approvals at once agree on one id.
 */
export async function productCollection(exec: Executor, itemId: string, productName: string): Promise<string> {
  const name = productName.trim().slice(0, PRODUCT_COLLECTION_NAME_CHARS).trim() || itemId;
  await exec
    .insert(collections)
    .values({ kind: 'product', externalId: itemId, name })
    .onConflictDoNothing({ target: [collections.kind, collections.externalId] });
  const [row] = await exec
    .select({ id: collections.id })
    .from(collections)
    .where(and(eq(collections.kind, 'product'), eq(collections.externalId, itemId)))
    .limit(1);
  if (!row) throw new Error(`product collection for item ${itemId} vanished`);
  return row.id;
}

export async function setMatchCollection(exec: Executor, id: string, collectionId: string): Promise<void> {
  await exec
    .update(productMatches)
    .set({ collectionId, updatedAt: sql`now()` })
    .where(eq(productMatches.id, id));
}

/** Stamps the approval time on the named candidates; one already approved keeps its first time. */
export async function markApproved(exec: Executor, matchId: string, awemeIds: readonly string[]): Promise<void> {
  if (awemeIds.length === 0) return;
  await exec
    .update(productMatchCandidates)
    .set({ approvedAt: sql`coalesce(${productMatchCandidates.approvedAt}, now())` })
    .where(and(eq(productMatchCandidates.matchId, matchId), inArray(productMatchCandidates.awemeId, [...awemeIds])));
}
