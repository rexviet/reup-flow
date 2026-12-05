/**
 * The product routes through a real Nest pipeline: the real `ApiKeyGuard`, a per-run
 * Postgres schema, the real addlivetag client against a local server replaying captured
 * responses, a `FakeParser` for approval, the real cover download against a local server,
 * and an in-memory object store that the real media route reads covers back from.
 */
import { INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { Pool } from 'pg';
import request from 'supertest';
import { ApiKeyGuard } from '../../src/auth/api-key.guard';
import { ConfigModule, ENV } from '../../src/config/config.module';
import type { Env } from '../../src/config/env';
import { DashboardMediaService, MEDIA_READER, type MediaReader } from '../../src/dashboard/dashboard.media';
import { DashboardMediaController } from '../../src/dashboard/dashboard.media.controller';
import { DB, PG_POOL } from '../../src/db/db.module';
import { ParserClient } from '../../src/parser/parser.client';
import { PARSER_CLIENT } from '../../src/parser/parser.module';
import { AddLiveTagClient } from '../../src/products/addlivetag.client';
import { fetchCover } from '../../src/products/cover-fetch';
import { MatchesController } from '../../src/products/matches.controller';
import { MatchesInternalController } from '../../src/products/matches.internal.controller';
import { COVER_FETCHER, MatchesService } from '../../src/products/matches.service';
import { ADDLIVETAG_CLIENT, ProductsController } from '../../src/products/products.controller';
import { STORAGE } from '../../src/storage/storage.module';
import type { PutResult, Storage } from '../../src/storage/storage.interface';
import { VideosService } from '../../src/videos/videos.service';
import { videoAweme } from '../support/aweme-fixtures';
import {
  applyForwardMigration,
  createEmptySchema,
  createTestPool,
  dropSchema,
  testDb,
  testSchemaName,
  truncateAll,
} from '../support/db';
import { FakeParser } from '../support/fake-parser';
import { fixedEnv } from '../support/fixed-env';
import { configureApp } from '../../src/bootstrap';

jest.setTimeout(60_000);

const SCHEMA = testSchemaName('products_e2e');
const API_KEY = 'products-e2e-api-key-not-real';
const ALT_KEY = 'alt-e2e-key-0123456789abcdef';
const BUCKET = 'reup-media';
const FIXTURES = resolve(__dirname, '../fixtures/products');
const MARKET = readFileSync(resolve(FIXTURES, 'market-may-xay-an-dam.json'), 'utf8');
const PRODUCT = readFileSync(resolve(FIXTURES, 'product-data-24711088926.json'), 'utf8');
const RESULT = JSON.parse(readFileSync(resolve(FIXTURES, 'match-result-bfm-045kn.json'), 'utf8'));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
const DOUYIN_CDN = 'https://p3-pc-sign.douyinpic.com';
// The last candidate's cover is missing on the CDN.
const MISSING_COVER = RESULT.candidates[3].cover_url.replace(DOUYIN_CDN, '');

/** `Storage` + `MediaReader` over one map, keyed like S3 (`source/` + key). */
class MemoryStore implements MediaReader {
  readonly objects = new Map<string, Buffer>();
  readonly removed: string[] = [];
  readonly storage: Storage = {
    put: (async (key: string, stream: Readable): Promise<PutResult> => {
      const chunks: Buffer[] = [];
      for await (const c of stream) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      this.objects.set(`source/${key}`, body);
      return { path: `s3://${BUCKET}/source/${key}`, bytes: body.length };
    }) as Storage['put'],
    exists: async (key) => this.objects.has(`source/${key}`),
    freeBytes: async () => Infinity,
    remove: async (key) => {
      this.removed.push(key);
      this.objects.delete(`source/${key}`);
    },
    removeStaleTemp: async () => [],
  };
  async open(key: string) {
    const data = this.objects.get(key);
    return data ? { status: 200 as const, body: Readable.from([data]), contentLength: data.length } : null;
  }
}

let pool: Pool;
let db: ReturnType<typeof testDb>;
let parser: FakeParser;
let parserClient: ParserClient;
let store: MemoryStore;
let app: INestApplication;
let upstream: Server;
let upstreamBase: string;
let altSeen: IncomingMessage[];
let coverHits: string[];
let marketReply: { status: number; body: string };
let onCover: (() => Promise<void>) | undefined;

async function boot(env: Partial<Env> = {}): Promise<INestApplication> {
  const fullEnv = fixedEnv({ API_KEY, DASHBOARD_MEDIA_SECRET: 'p'.repeat(40), STORAGE_BACKEND: 's3', S3_BUCKET: BUCKET, ...env });
  @Module({
    imports: [ConfigModule.withEnv(fullEnv)],
    controllers: [ProductsController, MatchesController, MatchesInternalController, DashboardMediaController],
    providers: [
      MatchesService,
      VideosService,
      { provide: DB, useFactory: () => db },
      { provide: PG_POOL, useFactory: () => pool },
      { provide: PARSER_CLIENT, useFactory: () => parserClient },
      { provide: STORAGE, useFactory: () => store.storage },
      { provide: MEDIA_READER, useFactory: () => store },
      {
        provide: DashboardMediaService,
        inject: [PG_POOL, ENV, MEDIA_READER],
        useFactory: (p: Pool, e: Env, r: MediaReader | null) => new DashboardMediaService(p, e, r, Date.now),
      },
      {
        provide: ADDLIVETAG_CLIENT,
        inject: [ENV],
        useFactory: (e: Env) => new AddLiveTagClient(e.ADD_LIVE_TAG_API_KEY, { baseUrl: upstreamBase, timeoutMs: 2000 }),
      },
      {
        // The real download, pointed at the local server instead of Douyin's CDN.
        provide: COVER_FETCHER,
        useValue: async (url: string) => {
          await onCover?.();
          return fetchCover(url.replace(DOUYIN_CDN, upstreamBase), { isAllowedHost: (h) => h === '127.0.0.1' });
        },
      },
      { provide: APP_GUARD, useClass: ApiKeyGuard },
    ],
  })
  class TestProductsModule {}
  const moduleRef = await Test.createTestingModule({ imports: [TestProductsModule] }).compile();
  const created = moduleRef.createNestApplication();
  // The production configuration, body size limit included.
  configureApp(created);
  await created.init();
  return created;
}

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  await applyForwardMigration(pool);
  db = testDb(pool);
  parser = new FakeParser();
  await parser.start();
  parserClient = new ParserClient({ baseUrl: parser.baseUrl });
  upstream = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.endsWith('.php')) {
      altSeen.push(req);
      const r = url.pathname === '/search/market.php' ? marketReply : { status: 200, body: PRODUCT };
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(r.body);
      return;
    }
    coverHits.push(url.pathname);
    if (url.pathname === MISSING_COVER) res.writeHead(404).end();
    else res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPEG);
  });
  await new Promise<void>((ok) => upstream.listen(0, '127.0.0.1', ok));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await parserClient.close();
  await parser.stop();
  upstream.closeAllConnections();
  await new Promise((ok) => upstream.close(ok));
  await pool.end();
  await dropSchema(SCHEMA);
});

beforeEach(async () => {
  await truncateAll(pool);
  parser.reset();
  store = new MemoryStore();
  altSeen = [];
  coverHits = [];
  marketReply = { status: 200, body: MARKET };
  onCover = undefined;
  app = await boot({ ADD_LIVE_TAG_API_KEY: ALT_KEY });
});
afterEach(async () => {
  await app.close();
});

const http = () => request(app.getHttpServer());
const authed = <T extends request.Test>(r: T) => r.set('X-Api-Key', API_KEY);

const MATCH_BODY = {
  item_id: '26293993569',
  shop_id: '299293784',
  name: '[KOL] Máy Xay Nấu Thức Ăn Cho Bé BEAR BFM-045KN Dung Tích 0.35L',
  category: 'Mẹ & Bé > Máy xay ăn dặm',
  price: 2_190_000,
  image_url: 'https://cf.shopee.vn/file/vn-11134207-7ra0g-m9zn9mui6t7y09',
};

async function claimedMatch(): Promise<{ id: string; claim: string }> {
  const created = await authed(http().post('/api/products/matches')).send(MATCH_BODY);
  expect(created.status).toBe(201);
  const claimed = await authed(http().post('/internal/product-matches/claim'));
  expect(claimed.status).toBe(200);
  return { id: claimed.body.match.id, claim: claimed.body.match.claim };
}

describe('every product route needs the API key', () => {
  it.each([
    ['get', '/api/products/suggestions?q=x'],
    ['post', '/api/products/lookup'],
    ['post', '/api/products/matches'],
    ['get', '/api/products/matches'],
    ['get', '/api/products/matches/0b6a3c1e-5f1e-4c1a-9d1e-0a0b0c0d0e0f'],
    ['post', '/api/products/matches/0b6a3c1e-5f1e-4c1a-9d1e-0a0b0c0d0e0f/approve'],
    ['post', '/internal/product-matches/claim'],
    ['post', '/internal/product-matches/0b6a3c1e-5f1e-4c1a-9d1e-0a0b0c0d0e0f/result'],
  ])('%s %s', async (method, path) => {
    const res = await (http() as unknown as Record<string, (p: string) => request.Test>)[method]!(path);
    expect(res.status).toBe(401);
    expect(altSeen).toHaveLength(0);
  });
});

describe('GET /api/products/suggestions', () => {
  it('answers the scored list and the market block, and the key never leaves the header', async () => {
    const res = await authed(http().get('/api/products/suggestions').query({ q: 'máy xay ăn dặm' }));
    expect(res.status).toBe(200);
    expect(res.body.market).toMatchObject({ total_products: 947, total_shops: 360, hhi: 0.1246 });
    expect(res.body.suggestions.length).toBeGreaterThan(5);
    expect(res.body.suggestions.every((s: { price: number }) => s.price >= 100_000)).toBe(true);
    expect(res.body.suggestions[0]).toHaveProperty('score_parts');
    expect(altSeen).toHaveLength(1);
    expect(altSeen[0]!.headers['x-api-key']).toBe(ALT_KEY);
    const url = new URL(altSeen[0]!.url ?? '', 'http://x');
    expect(url.searchParams.get('sort')).toBe('sold_30d');
    expect(url.searchParams.get('limit')).toBe('100');
    expect(JSON.stringify(res.body)).not.toContain(ALT_KEY);
  });

  it('passes addlivetag quota errors through as 429 with its words', async () => {
    marketReply = { status: 429, body: JSON.stringify({ status: 'error', error: 'Too many requests', reason: 'quota' }) };
    const res = await authed(http().get('/api/products/suggestions').query({ q: 'x' }));
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('addlivetag: Too many requests (quota)');
  });

  it('answers 503 without calling out when no key is configured', async () => {
    await app.close();
    app = await boot({ ADD_LIVE_TAG_API_KEY: undefined });
    const res = await authed(http().get('/api/products/suggestions').query({ q: 'x' }));
    expect(res.status).toBe(503);
    expect(altSeen).toHaveLength(0);
  });

  it('refuses a missing keyword with 400', async () => {
    expect((await authed(http().get('/api/products/suggestions'))).status).toBe(400);
  });
});

describe('POST /api/products/lookup', () => {
  it('reads the item from a product link and answers the product', async () => {
    const res = await authed(http().post('/api/products/lookup')).send({
      url: 'https://shopee.vn/May-Hut-Bui-Mini-i.347048079.24711088926?sp_atk=x',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      item_id: '24711088926',
      shop_id: '347048079',
      price: 302000,
      image_url: 'https://cf.shopee.vn/file/vn-11134207-7r98o-lxwc2t7paimzcc',
      category: 'Thiết Bị Điện Gia Dụng > Thiết bị điện gia dụng nhỏ > Máy hút bụi & Thiết bị làm sạch sàn',
      commission_rate: 0.025,
    });
    expect(new URL(altSeen[0]!.url ?? '', 'http://x').searchParams.get('item_id')).toBe('24711088926');
  });

  it('refuses a link that is not Shopee without calling anything', async () => {
    const res = await authed(http().post('/api/products/lookup')).send({ url: 'https://example.com/i.1.2' });
    expect(res.status).toBe(400);
    expect(altSeen).toHaveLength(0);
  });
});

describe('match requests', () => {
  it('creates one open request per product and lists it', async () => {
    const a = await authed(http().post('/api/products/matches')).send(MATCH_BODY);
    const b = await authed(http().post('/api/products/matches')).send(MATCH_BODY);
    expect(a.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body).toMatchObject({ state: 'pending', item_id: '26293993569', product: { name: MATCH_BODY.name } });
    const list = await authed(http().get('/api/products/matches').query({ item_id: '26293993569' }));
    expect(list.body.items.map((m: { id: string }) => m.id)).toEqual([a.body.id]);
  });

  it('refuses a product image that is not an https Shopee image', async () => {
    for (const image_url of ['file:///etc/passwd', 'http://cf.shopee.vn/file/x', 'https://169.254.169.254/x', 'https://cf.shopee.vn.evil.example/x']) {
      const res = await authed(http().post('/api/products/matches')).send({ ...MATCH_BODY, image_url });
      expect(res.status).toBe(400);
    }
    const cdn = await authed(http().post('/api/products/matches')).send({
      ...MATCH_BODY,
      image_url: 'https://down-vn.img.susercontent.com/file/vn-11134207-7ra0g-m9zn9mui6t7y09',
    });
    expect(cdn.status).toBe(201);
  });

  it('claims nothing when nothing waits', async () => {
    const res = await authed(http().post('/internal/product-matches/claim'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ match: null });
  });

  it('stores the matcher output exactly, saves covers, and serves them through signed links', async () => {
    const { id, claim } = await claimedMatch();
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...RESULT });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'done', candidates: 4, covers: 3 });

    const got = await authed(http().get(`/api/products/matches/${id}`));
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ state: 'done', queries: RESULT.queries, tokens: RESULT.tokens, crop: RESULT.crop });
    const cands = got.body.candidates;
    expect(cands.map((c: { aweme_id: string; rank: number }) => [c.aweme_id, c.rank])).toEqual(
      RESULT.candidates.map((c: { aweme_id: string }, i: number) => [c.aweme_id, i + 1]),
    );
    for (const [i, c] of cands.entries()) {
      const src = RESULT.candidates[i];
      expect(c).toMatchObject({
        text_tier: src.text_tier,
        matched_tokens: src.matched_tokens,
        desc: src.desc,
        author: src.author,
        query: src.query,
        likes: src.likes,
        url: `https://www.douyin.com/video/${src.aweme_id}`,
      });
      expect(c.score).toBeCloseTo(src.score, 4);
      if (src.image_score === null) expect(c.image_score).toBeNull();
      else expect(c.image_score).toBeCloseTo(src.image_score, 4);
    }
    // The missing cover has no link; the others open as JPEG without the API key.
    expect(cands[3].cover_url).toBeNull();
    const cover = await http().get(cands[0].cover_url);
    expect(cover.status).toBe(200);
    expect(cover.headers['content-type']).toBe('image/jpeg');
    expect(Buffer.from(cover.body as Buffer)).toEqual(JPEG);
    // One upload id per result call, under the match.
    const keys = [...store.objects.keys()].sort();
    const upload = /^source\/product-covers\/[0-9a-f-]{36}\/([0-9a-f-]{36})\//.exec(keys[0] ?? '')?.[1];
    expect(upload).toBeDefined();
    expect(upload).not.toBe(claim);
    expect(keys).toEqual(
      RESULT.candidates
        .slice(0, 3)
        .map((c: { aweme_id: string }) => `source/product-covers/${id}/${upload}/${c.aweme_id}.jpg`)
        .sort(),
    );
  });

  it('refuses a result from a stale claim with 409 and keeps no cover of it', async () => {
    const { id } = await claimedMatch();
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({
      claim: '0b6a3c1e-5f1e-4c1a-9d1e-0a0b0c0d0e0f',
      ...RESULT,
    });
    expect(res.status).toBe(409);
    expect(coverHits).toEqual([]);
    expect(store.objects.size).toBe(0);
  });

  it('removes the saved covers when the claim is lost while they download', async () => {
    const { id, claim } = await claimedMatch();
    // Another worker takes the request over while the covers are being copied.
    let takenOver = false;
    onCover = async () => {
      if (takenOver) return;
      takenOver = true;
      await pool.query(
        `UPDATE product_matches SET claim = gen_random_uuid(), lease_expires_at = now() + interval '10 minutes' WHERE id = $1`,
        [id],
      );
    };
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...RESULT });
    expect(res.status).toBe(409);
    expect(coverHits.length).toBeGreaterThan(0);
    expect(store.objects.size).toBe(0);
    const removed = new RegExp(`^product-covers/${id}/[0-9a-f-]{36}/(\\d+)\\.jpg$`);
    expect(store.removed.map((k) => removed.exec(k)?.[1]).sort()).toEqual(
      RESULT.candidates.slice(0, 3).map((c: { aweme_id: string }) => c.aweme_id).sort(),
    );
    const got = await authed(http().get(`/api/products/matches/${id}`));
    expect(got.body).toMatchObject({ state: 'running', candidates: [] });
  });

  it('a late call under an old claim never removes the covers of the result that was accepted', async () => {
    const { id, claim: late } = await claimedMatch();
    // While the late call copies its covers, its lease runs out and another worker claims the
    // request and stores its own result, covers and all.
    let current = '';
    onCover = async () => {
      if (current) return;
      onCover = undefined;
      await pool.query(`UPDATE product_matches SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
      const again = await authed(http().post('/internal/product-matches/claim'));
      current = again.body.match.claim;
      const won = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim: current, ...RESULT });
      expect(won.status).toBe(200);
    };
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim: late, ...RESULT });
    expect(res.status).toBe(409);
    expect(current).not.toBe('');
    // Only the late call's objects went; every accepted cover still opens.
    const got = await authed(http().get(`/api/products/matches/${id}`));
    const urls = got.body.candidates.map((c: { cover_url: string | null }) => c.cover_url).filter((u: string | null) => u);
    expect(urls).toHaveLength(3);
    for (const url of urls) expect((await http().get(url)).status).toBe(200);
  });

  it('two calls under the same claim never remove the covers of the one that was accepted', async () => {
    const { id, claim } = await claimedMatch();
    // While the first call copies its covers, a second call with the same claim (a retry, or an
    // overlapping request) stores its result; the first call is then refused and cleans up.
    let second = 0;
    onCover = async () => {
      onCover = undefined;
      const won = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...RESULT });
      second = won.status;
    };
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...RESULT });
    expect(second).toBe(200);
    expect(res.status).toBe(409);
    // The refused call removed every object it wrote, and only those: its upload folder is not the
    // accepted one's.
    const folder = (k: string) => k.split('/').at(-2);
    const kept = [...store.objects.keys()];
    expect(kept).toHaveLength(3);
    expect(store.removed).toHaveLength(3);
    expect(new Set(kept.map(folder)).size).toBe(1);
    expect(store.removed.map(folder)).not.toContain(folder(kept[0]!));
    const got = await authed(http().get(`/api/products/matches/${id}`));
    const urls = got.body.candidates.map((c: { cover_url: string | null }) => c.cover_url).filter((u: string | null) => u);
    expect(urls).toHaveLength(3);
    for (const url of urls) expect((await http().get(url)).status).toBe(200);
  });

  it('accepts a full-size result: 300 candidates with signed cover URLs and long captions', async () => {
    const { id, claim } = await claimedMatch();
    const base = RESULT.candidates[0];
    const candidates = Array.from({ length: 300 }, (_, i) => ({
      ...base,
      aweme_id: String(7_600_000_000_000_000_000n + BigInt(i)),
      // Not a Douyin host: no cover is downloaded, the size is what is under test.
      cover_url: `https://example.invalid/${'x'.repeat(320)}?i=${i}`,
      desc: '小熊辅食机'.repeat(40),
      score: 3 - i / 1000,
    }));
    const body = { claim, ...RESULT, candidates };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(300_000);
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'done', candidates: 300 });
  });

  it('records the worker error', async () => {
    const { id, claim } = await claimedMatch();
    const res = await authed(http().post(`/internal/product-matches/${id}/result`)).send({
      claim,
      error: 'Douyin cookie has no sessionid (signed in); refresh it from a douyin.com tab',
    });
    expect(res.status).toBe(200);
    const got = await authed(http().get(`/api/products/matches/${id}`));
    expect(got.body).toMatchObject({ state: 'failed', error: expect.stringMatching(/sessionid/) });
  });

  it('refuses a malformed result with 400', async () => {
    const { id, claim } = await claimedMatch();
    const bad = { ...RESULT, candidates: [{ ...RESULT.candidates[0], text_tier: 5 }] };
    expect((await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...bad })).status).toBe(400);
    const dup = { ...RESULT, candidates: [RESULT.candidates[0], RESULT.candidates[0]] };
    expect((await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...dup })).status).toBe(400);
  });
});

describe('POST /api/products/matches/:id/approve', () => {
  async function doneMatch(): Promise<string> {
    const { id, claim } = await claimedMatch();
    await authed(http().post(`/internal/product-matches/${id}/result`)).send({ claim, ...RESULT });
    return id;
  }

  it('queues the ticked videos into the product collection, and one failure does not stop the rest', async () => {
    const id = await doneMatch();
    const ok = RESULT.candidates[0].aweme_id as string;
    const gone = RESULT.candidates[1].aweme_id as string;
    parser.respondWith((req, res) => {
      const asked = new URL(req.url ?? '/', 'http://x').searchParams.get('aweme_id');
      if (asked === gone) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 200, router: '/api/douyin/web/fetch_one_video', data: { aweme_detail: null } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 200,
          router: '/api/douyin/web/fetch_one_video',
          data: { aweme_detail: { ...videoAweme(), aweme_id: asked } },
        }),
      );
    });

    const res = await authed(http().post(`/api/products/matches/${id}/approve`)).send({ aweme_ids: [gone, ok] });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      expect.objectContaining({ aweme_id: gone, http_status: 404 }),
      { aweme_id: ok, status: 'pending' },
    ]);

    const { rows: col } = await pool.query(`SELECT id, kind, external_id, name FROM collections WHERE kind = 'product'`);
    expect(col).toEqual([
      { id: res.body.collection_id, kind: 'product', external_id: '26293993569', name: MATCH_BODY.name.slice(0, 120) },
    ]);
    const { rows: vids } = await pool.query(`SELECT aweme_id, collection_id, collection_manual FROM videos`);
    expect(vids).toEqual([{ aweme_id: ok, collection_id: res.body.collection_id, collection_manual: true }]);
    const { rows: loc } = await pool.query(`SELECT localize_on_done FROM videos WHERE aweme_id = $1`, [ok]);
    expect(loc).toEqual([{ localize_on_done: true }]);

    const got = await authed(http().get(`/api/products/matches/${id}`));
    expect(got.body.collection_id).toBe(res.body.collection_id);
    const approved = got.body.candidates.filter((c: { approved_at: string | null }) => c.approved_at !== null);
    expect(approved.map((c: { aweme_id: string }) => c.aweme_id)).toEqual([ok]);

    // Approving it again answers its current status instead of failing.
    const again = await authed(http().post(`/api/products/matches/${id}/approve`)).send({ aweme_ids: [ok] });
    expect(again.body.results).toEqual([{ aweme_id: ok, status: 'pending' }]);
    expect(again.body.collection_id).toBe(res.body.collection_id);
  });

  it('refuses a video that is not a candidate of the match', async () => {
    const id = await doneMatch();
    const res = await authed(http().post(`/api/products/matches/${id}/approve`)).send({ aweme_ids: ['123'] });
    expect(res.status).toBe(400);
    expect(parser.requests).toHaveLength(0);
  });

  it('refuses a match that has no result yet', async () => {
    const { id } = await claimedMatch();
    const res = await authed(http().post(`/api/products/matches/${id}/approve`)).send({ aweme_ids: ['1'] });
    expect(res.status).toBe(409);
  });
});
