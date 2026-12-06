/**
 * The product-matches migration: it widens `collections.kind` to take 'product' and
 * nothing else, its constraints refuse the rows the code must never store, and the
 * rollback restores the old CHECK but refuses while a product collection exists.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { FORWARD_MIGRATIONS, createEmptySchema, createTestPool, dropSchema, testSchemaName } from '../support/db';

jest.setTimeout(60_000);

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const UP = readFileSync(resolve(MIGRATIONS_DIR, '261126-product-matches.sql'), 'utf8');
const DOWN = readFileSync(resolve(MIGRATIONS_DIR, '261126-product-matches.down.sql'), 'utf8');
const BEFORE = FORWARD_MIGRATIONS.slice(
  0,
  FORWARD_MIGRATIONS.findIndex((f) => f.endsWith('261126-product-matches.sql')),
);

const SCHEMA = testSchemaName('product_matches_mig');
let pool: Pool;

async function fresh(): Promise<void> {
  await pool.end().catch(() => undefined);
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  for (const file of BEFORE) await pool.query(readFileSync(file, 'utf8'));
}

async function rejects(statement: string, params: unknown[] = []): Promise<string> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query(statement, params);
  } catch (err) {
    return (err as Error).message;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  throw new Error(`statement unexpectedly succeeded: ${statement}`);
}

const PRODUCT = JSON.stringify({ name: 'Máy xay', image_url: 'https://cf.shopee.vn/file/x' });

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
});
afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

describe('forward', () => {
  beforeAll(async () => {
    await fresh();
    await pool.query(UP);
  });

  it('accepts a product collection named by its Shopee item id', async () => {
    await pool.query(`INSERT INTO collections (kind, external_id, name) VALUES ('product', '26293993569', 'Máy xay')`);
    const { rows } = await pool.query(`SELECT kind FROM collections WHERE external_id = '26293993569'`);
    expect(rows).toEqual([{ kind: 'product' }]);
  });

  it('still refuses a kind nobody defined', async () => {
    expect(await rejects(`INSERT INTO collections (kind, external_id, name) VALUES ('shop', 'x', 'x')`)).toMatch(
      /collections_kind_check/,
    );
  });

  it('refuses a product collection without an item id', async () => {
    expect(await rejects(`INSERT INTO collections (kind, name) VALUES ('product', 'x')`)).toMatch(
      /collections_external_id_check/,
    );
  });

  it('refuses a running request without a claim and lease', async () => {
    expect(
      await rejects(`INSERT INTO product_matches (item_id, product, state) VALUES ('1', $1, 'running')`, [PRODUCT]),
    ).toMatch(/product_matches_claim_check/);
  });

  it('refuses an item id that is not digits', async () => {
    expect(await rejects(`INSERT INTO product_matches (item_id, product) VALUES ('1; drop', $1)`, [PRODUCT])).toMatch(
      /item_id_check/,
    );
  });

  it('lets a product collection be deleted: the match only forgets it', async () => {
    const { rows: c } = await pool.query(
      `INSERT INTO collections (kind, external_id, name) VALUES ('product', '777', 'x') RETURNING id`,
    );
    const { rows: m } = await pool.query(
      `INSERT INTO product_matches (item_id, product, collection_id) VALUES ('777', $1, $2) RETURNING id`,
      [PRODUCT, c[0].id],
    );
    await pool.query(`DELETE FROM collections WHERE id = $1`, [c[0].id]);
    const { rows } = await pool.query(`SELECT collection_id FROM product_matches WHERE id = $1`, [m[0].id]);
    expect(rows).toEqual([{ collection_id: null }]);
  });

  it('refuses a text tier outside 0..2 and a non-numeric video id', async () => {
    const { rows } = await pool.query(`INSERT INTO product_matches (item_id, product) VALUES ('1', $1) RETURNING id`, [
      PRODUCT,
    ]);
    const id = rows[0].id;
    expect(
      await rejects(
        `INSERT INTO product_match_candidates (match_id, aweme_id, rank, score, text_tier) VALUES ($1, '7', 1, 1, 3)`,
        [id],
      ),
    ).toMatch(/text_tier_check/);
    expect(
      await rejects(
        `INSERT INTO product_match_candidates (match_id, aweme_id, rank, score, text_tier) VALUES ($1, '../x', 1, 1, 0)`,
        [id],
      ),
    ).toMatch(/aweme_id_check/);
  });
});

describe('rollback', () => {
  beforeEach(async () => {
    await fresh();
    await pool.query(UP);
  });

  it('refuses while a product collection exists, and changes nothing', async () => {
    await pool.query(`INSERT INTO collections (kind, external_id, name) VALUES ('product', '1', 'x')`);
    expect(await rejects(DOWN)).toMatch(/product collections exist/);
    const { rows } = await pool.query(`SELECT to_regclass('product_matches') IS NOT NULL AS present`);
    expect(rows).toEqual([{ present: true }]);
  });

  it('drops the tables and restores the old CHECK when no product collection exists', async () => {
    await pool.query(DOWN);
    const { rows } = await pool.query(`SELECT to_regclass('product_matches') IS NULL AS gone`);
    expect(rows).toEqual([{ gone: true }]);
    expect(await rejects(`INSERT INTO collections (kind, external_id, name) VALUES ('product', '1', 'x')`)).toMatch(
      /collections_kind_check/,
    );
  });
});
