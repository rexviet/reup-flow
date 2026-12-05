/**
 * The product-match queue against a real Postgres: one open request per product, a
 * claim that two workers cannot both win (with genuine overlap proven), leases that
 * expire on the database clock, and results accepted only from the current claim.
 */
import type { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../src/db/schema';
import {
  claimNextMatch,
  createMatch,
  failMatch,
  finishMatch,
  getMatch,
  listCandidates,
  listMatches,
  markApproved,
  productCollection,
  type CandidateInput,
} from '../../src/db/product-matches.repository';
import {
  applyForwardMigration,
  createEmptySchema,
  createTestPool,
  dropSchema,
  testDb,
  testSchemaName,
  truncateAll,
} from '../support/db';
import { assertGenuineOverlap, runConcurrentlyHoldingLocks } from '../support/concurrency-harness';

jest.setTimeout(60_000);

const SCHEMA = testSchemaName('product_matches');
const OPTS = { leaseSeconds: 600, maxAttempts: 3 };
const PRODUCT = { name: 'Máy Xay Ăn Dặm Bear BFM-045KN', category: 'Mẹ & Bé', price: 2_190_000, image_url: 'https://cf.shopee.vn/file/x', link: null };

let pool: Pool;
let db: ReturnType<typeof testDb>;

const candidate = (awemeId: string, over: Partial<CandidateInput> = {}): CandidateInput => ({
  awemeId,
  score: 1.5,
  textTier: 1,
  imageScore: 0.5,
  matchedTokens: ['小熊'],
  coverKey: null,
  desc: '小熊辅食机',
  durationS: 30,
  likes: 10,
  author: 'a',
  query: '小熊 辅食机 BFM-045KN',
  ...over,
});

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA, { max: 8 });
  await applyForwardMigration(pool);
  db = testDb(pool);
});
afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});
beforeEach(() => truncateAll(pool));

describe('createMatch', () => {
  it('creates a pending request', async () => {
    const m = await createMatch(db, { itemId: '26293993569', shopId: '299293784', product: PRODUCT });
    expect(m).toMatchObject({ itemId: '26293993569', shopId: '299293784', state: 'pending', attempts: 0, claim: null });
    expect(m.product).toEqual(PRODUCT);
  });

  it('answers the open request instead of opening a second one for the same product', async () => {
    const a = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const b = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    expect(b.id).toBe(a.id);
    expect(await listMatches(db, '1', 10)).toHaveLength(1);
  });

  it('opens a new request once the previous one is finished', async () => {
    const a = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    await pool.query(`UPDATE product_matches SET state = 'failed' WHERE id = $1`, [a.id]);
    const b = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    expect(b.id).not.toBe(a.id);
  });
});

describe('claimNextMatch', () => {
  it('claims the oldest pending request with a lease on the database clock', async () => {
    const first = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    await createMatch(db, { itemId: '2', shopId: null, product: PRODUCT });
    const claimed = await claimNextMatch(db, OPTS);
    expect(claimed?.id).toBe(first.id);
    expect(claimed?.state).toBe('running');
    expect(claimed?.claim).toMatch(/^[0-9a-f-]{36}$/);
    expect(claimed?.attempts).toBe(1);
    const { rows } = await pool.query(
      `SELECT lease_expires_at - now() BETWEEN interval '9 minutes' AND interval '10 minutes' AS ok FROM product_matches WHERE id = $1`,
      [first.id],
    );
    expect(rows).toEqual([{ ok: true }]);
  });

  it('answers null when nothing is waiting', async () => {
    expect(await claimNextMatch(db, OPTS)).toBeNull();
  });

  it('does not take a running request whose lease is still live', async () => {
    await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    expect(await claimNextMatch(db, OPTS)).not.toBeNull();
    expect(await claimNextMatch(db, OPTS)).toBeNull();
  });

  it('takes back a running request whose lease expired, under a new claim', async () => {
    await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const a = await claimNextMatch(db, OPTS);
    await pool.query(`UPDATE product_matches SET lease_expires_at = now() - interval '1 second'`);
    const b = await claimNextMatch(db, OPTS);
    expect(b?.id).toBe(a!.id);
    expect(b?.claim).not.toBe(a!.claim);
    expect(b?.attempts).toBe(2);
  });

  it('fails a request whose worker died on it maxAttempts times instead of retrying forever', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    for (let i = 0; i < 3; i++) {
      expect(await claimNextMatch(db, OPTS)).not.toBeNull();
      await pool.query(`UPDATE product_matches SET lease_expires_at = now() - interval '1 second'`);
    }
    expect(await claimNextMatch(db, OPTS)).toBeNull();
    const after = await getMatch(db, m.id);
    expect(after).toMatchObject({ state: 'failed', claim: null });
    expect(after?.error).toMatch(/3 attempts/);
  });

  it('gives one request to exactly one of two workers claiming at the same moment', async () => {
    await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const pools = [createTestPool(SCHEMA, { statementTimeoutMs: 5000 }), createTestPool(SCHEMA, { statementTimeoutMs: 5000 })];
    try {
      const dbs = pools.map((p) => drizzle(p, { schema }));
      const { outcomes, intervals } = await runConcurrentlyHoldingLocks(dbs, (tx) => claimNextMatch(tx, OPTS));
      assertGenuineOverlap(intervals);
      // Neither was blocked into a timeout: SKIP LOCKED let the loser see nothing.
      expect(outcomes.every((o) => o.status === 'fulfilled')).toBe(true);
      const won = outcomes.map((o) => (o.status === 'fulfilled' ? o.value : undefined)).filter((v) => v);
      expect(won).toHaveLength(1);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it('gives two requests to two workers claiming at the same moment, one each', async () => {
    await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    await createMatch(db, { itemId: '2', shopId: null, product: PRODUCT });
    const pools = [createTestPool(SCHEMA, { statementTimeoutMs: 5000 }), createTestPool(SCHEMA, { statementTimeoutMs: 5000 })];
    try {
      const dbs = pools.map((p) => drizzle(p, { schema }));
      const { outcomes, intervals } = await runConcurrentlyHoldingLocks(dbs, (tx) => claimNextMatch(tx, OPTS));
      assertGenuineOverlap(intervals);
      const ids = outcomes.map((o) => (o.status === 'fulfilled' ? o.value?.id : 'rejected'));
      expect(new Set(ids).size).toBe(2);
      expect(ids).not.toContain(undefined);
      expect(ids).not.toContain('rejected');
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });
});

describe('finishMatch / failMatch', () => {
  it('stores the candidates in rank order and closes the request', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const c = await claimNextMatch(db, OPTS);
    const ok = await finishMatch(db, m.id, c!.claim!, {
      queries: ['小熊 辅食机 BFM-045KN', '小熊电器 婴儿辅食机'],
      tokens: { brand: ['小熊'], model: ['bfm-045kn'] },
      crop: { query: 'baby food maker', boxes: 3, top_score: 0.536, fallback: false },
      candidates: [candidate('7', { score: 2.9, textTier: 2 }), candidate('8', { imageScore: null, score: 1 })],
    });
    expect(ok).toBe(true);
    const after = await getMatch(db, m.id);
    expect(after).toMatchObject({ state: 'done', claim: null, leaseExpiresAt: null, error: null });
    expect(after?.queries).toEqual(['小熊 辅食机 BFM-045KN', '小熊电器 婴儿辅食机']);
    expect(after?.crop).toEqual({ query: 'baby food maker', boxes: 3, top_score: 0.536, fallback: false });
    const rows = await listCandidates(db, m.id);
    expect(rows.map((r) => [r.awemeId, r.rank, r.textTier, r.imageScore])).toEqual([
      ['7', 1, 2, 0.5],
      ['8', 2, 1, null],
    ]);
  });

  it('refuses a result from a claim that is no longer current, and stores nothing', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const stale = await claimNextMatch(db, OPTS);
    await pool.query(`UPDATE product_matches SET lease_expires_at = now() - interval '1 second'`);
    const current = await claimNextMatch(db, OPTS);
    const result = { queries: ['q q'], tokens: null, crop: null, candidates: [candidate('7')] };
    expect(await finishMatch(db, m.id, stale!.claim!, result)).toBe(false);
    expect(await failMatch(db, m.id, stale!.claim!, 'boom')).toBe(false);
    expect(await listCandidates(db, m.id)).toEqual([]);
    expect((await getMatch(db, m.id))?.state).toBe('running');
    expect(await finishMatch(db, m.id, current!.claim!, result)).toBe(true);
  });

  it('refuses a second result for the same claim', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const c = await claimNextMatch(db, OPTS);
    const result = { queries: ['q q'], tokens: null, crop: null, candidates: [candidate('7')] };
    expect(await finishMatch(db, m.id, c!.claim!, result)).toBe(true);
    expect(await finishMatch(db, m.id, c!.claim!, result)).toBe(false);
  });

  it('records the worker error and closes the request', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const c = await claimNextMatch(db, OPTS);
    expect(await failMatch(db, m.id, c!.claim!, 'Douyin cookie has no sessionid')).toBe(true);
    expect(await getMatch(db, m.id)).toMatchObject({ state: 'failed', error: 'Douyin cookie has no sessionid', claim: null });
  });
});

describe('productCollection / markApproved', () => {
  it('creates the product collection once, named after the product, cut to 120 characters', async () => {
    const long = 'x'.repeat(300);
    const a = await productCollection(db, '26293993569', long);
    const b = await productCollection(db, '26293993569', 'another name');
    expect(b).toBe(a);
    const { rows } = await pool.query(`SELECT kind, external_id, name, sec_user_id FROM collections WHERE id = $1`, [a]);
    expect(rows).toEqual([{ kind: 'product', external_id: '26293993569', name: 'x'.repeat(120), sec_user_id: null }]);
  });

  it('falls back to the item id for a blank name', async () => {
    const id = await productCollection(db, '5', '   ');
    const { rows } = await pool.query(`SELECT name FROM collections WHERE id = $1`, [id]);
    expect(rows).toEqual([{ name: '5' }]);
  });

  it('stamps approval on the named candidates only', async () => {
    const m = await createMatch(db, { itemId: '1', shopId: null, product: PRODUCT });
    const c = await claimNextMatch(db, OPTS);
    await finishMatch(db, m.id, c!.claim!, { queries: ['q q'], tokens: null, crop: null, candidates: [candidate('7'), candidate('8')] });
    await markApproved(db, m.id, ['8']);
    const rows = await listCandidates(db, m.id);
    expect(rows.find((r) => r.awemeId === '7')?.approvedAt).toBeNull();
    expect(rows.find((r) => r.awemeId === '8')?.approvedAt).toBeInstanceOf(Date);
  });
});
