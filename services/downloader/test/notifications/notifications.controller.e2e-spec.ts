/**
 * `/api/notifications` through a real Nest pipeline with the API key guard and the real
 * `NotificationsModule`, against the migration on the dedicated test Postgres.
 */
import { Global, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { ApiKeyGuard } from '../../src/auth/api-key.guard';
import { ConfigModule } from '../../src/config/config.module';
import { PG_POOL } from '../../src/db/db.module';
import { NOTIFIABLE, type INotifiable } from '../../src/notifications/notifiable';
import { NotificationsModule } from '../../src/notifications/notifications.module';
import { applyForwardMigration, createEmptySchema, createTestPool, dropSchema, testSchemaName, truncateAll } from '../support/db';
import { fixedEnv } from '../support/fixed-env';

jest.setTimeout(30_000);

const API_KEY = 'notifications-e2e-api-key-not-real';
const SCHEMA = testSchemaName('notifications_http');
const MISSING = '00000000-0000-4000-8000-000000000000';

let pool: Pool;
let app: INestApplication;
let notifiable: INotifiable;

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  await applyForwardMigration(pool);

  // PG_POOL comes from the global DbModule in the app; this global module stands in for it.
  @Global()
  @Module({ providers: [{ provide: PG_POOL, useValue: pool }], exports: [PG_POOL] })
  class TestPoolModule {}

  @Module({
    imports: [ConfigModule.withEnv(fixedEnv({ API_KEY })), TestPoolModule, NotificationsModule],
    providers: [{ provide: APP_GUARD, useClass: ApiKeyGuard }],
  })
  class TestNotificationsModule {}

  const moduleRef = await Test.createTestingModule({ imports: [TestNotificationsModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  notifiable = app.get<INotifiable>(NOTIFIABLE);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await dropSchema(SCHEMA);
});

afterEach(async () => {
  await truncateAll(pool);
});

const get = (path: string): request.Test => request(app.getHttpServer()).get(path).set('X-Api-Key', API_KEY);
const post = (path: string, body?: object): request.Test =>
  request(app.getHttpServer()).post(path).set('X-Api-Key', API_KEY).send(body ?? {});

async function seed(n: number, at = '2026-12-06T00:00:00.000Z'): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool.query(
      `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref, created_at)
       VALUES ('attention', $1, $1, 'video', '1', $2)`,
      [`seed-${i}`, at],
    );
  }
}

describe('auth', () => {
  it('every route requires X-Api-Key', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/notifications').expect(401);
    await request(server).post(`/api/notifications/${MISSING}/read`).expect(401);
    await request(server).post('/api/notifications/read-all').send({ as_of: new Date().toISOString() }).expect(401);
  });
});

describe('GET /api/notifications', () => {
  it('returns items shaped for the web, the total unread count, and a cursor', async () => {
    const created = await notifiable.createNotification({
      kind: 'channel_new_video',
      dedupeKey: 'channel:MS4w:7300',
      title: 'Kênh có video mới',
      body: 'Tên kênh',
      target: { type: 'external', url: 'https://www.douyin.com/video/7300' },
    });
    expect(created).not.toBeNull();
    await seed(11);

    const res = await get('/api/notifications').expect(200);
    expect(res.body.unread_count).toBe(12);
    expect(res.body.items).toHaveLength(10);
    expect(typeof res.body.next_cursor).toBe('string');
    // The server's clock, for the web to send back to read-all.
    expect(Number.isNaN(Date.parse(res.body.as_of))).toBe(false);
    expect(res.body.items[0]).toEqual({
      id: created!.id,
      kind: 'channel_new_video',
      title: 'Kênh có video mới',
      body: 'Tên kênh',
      target: { type: 'external', ref: 'https://www.douyin.com/video/7300' },
      created_at: created!.createdAt.toISOString(),
      read_at: null,
      resolved_at: null,
    });
  });

  it('pages with the cursor over tied created_at: no duplicate, no gap, last page has no cursor', async () => {
    await seed(25);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await get(
        `/api/notifications?limit=10${cursor ? `&before=${cursor}` : ''}`,
      ).expect(200);
      seen.push(...res.body.items.map((i: { id: string }) => i.id));
      cursor = res.body.next_cursor;
    } while (cursor);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });

  it.each(['0', '101', 'abc', '1.5'])('rejects limit=%s with 400', async (limit) => {
    await get(`/api/notifications?limit=${limit}`).expect(400);
  });

  it('accepts limit at both bounds', async () => {
    await get('/api/notifications?limit=1').expect(200);
    await get('/api/notifications?limit=100').expect(200);
  });

  it('rejects a malformed cursor with 400', async () => {
    await get('/api/notifications?before=not-a-cursor').expect(400);
    await get(`/api/notifications?before=${Buffer.from('x|y').toString('base64url')}`).expect(400);
  });
});

describe('POST /api/notifications/:id/read', () => {
  it('marks read, and a second call is still 200 with the same read_at', async () => {
    await seed(1);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM notifications');
    const first = await post(`/api/notifications/${rows[0].id}/read`).expect(200);
    expect(first.body.id).toBe(rows[0].id);
    expect(typeof first.body.read_at).toBe('string');
    const second = await post(`/api/notifications/${rows[0].id}/read`).expect(200);
    expect(second.body).toEqual(first.body);
    expect((await get('/api/notifications').expect(200)).body.unread_count).toBe(0);
  });

  it('404 for an unknown id, 400 for a malformed one', async () => {
    await post(`/api/notifications/${MISSING}/read`).expect(404);
    await post('/api/notifications/not-a-uuid/read').expect(400);
  });
});

describe('POST /api/notifications/read-all', () => {
  it('marks rows up to as_of read and leaves later ones unread', async () => {
    await seed(3, '2026-12-06T00:00:00.000Z');
    await pool.query(
      `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref, created_at)
       VALUES ('attention', 'later', 'later', 'video', '1', '2026-12-06T00:00:05.000Z')`,
    );
    const res = await post('/api/notifications/read-all', { as_of: '2026-12-06T00:00:01.000Z' }).expect(200);
    expect(res.body).toEqual({ updated: 3 });
    expect((await get('/api/notifications').expect(200)).body.unread_count).toBe(1);
  });

  it('as_of from the list response marks everything that list showed', async () => {
    await notifiable.createNotification({
      kind: 'attention',
      dedupeKey: 'fresh',
      title: 'fresh',
      body: '',
      target: { type: 'video', awemeId: '1' },
    });
    const list = await get('/api/notifications').expect(200);
    await post('/api/notifications/read-all', { as_of: list.body.as_of }).expect(200);
    expect((await get('/api/notifications').expect(200)).body.unread_count).toBe(0);
  });

  it('rejects a missing or non-ISO as_of with 400', async () => {
    await post('/api/notifications/read-all', {}).expect(400);
    await post('/api/notifications/read-all', { as_of: 'yesterday' }).expect(400);
  });
});
