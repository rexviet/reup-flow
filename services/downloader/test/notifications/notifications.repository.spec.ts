/**
 * `NotificationsRepository` against the real migration on the dedicated test Postgres:
 * dedupe under overlap, keyset pages over tied `created_at`, read-all bounded by the
 * moment the list was seen, and resolve keeping an earlier `read_at`.
 */
import type { Pool, PoolClient } from 'pg';
import { NotificationsRepository } from '../../src/notifications/notifications.repository';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { NotificationDraft } from '../../src/notifications/notifiable';
import { applyForwardMigration, createEmptySchema, createTestPool, dropSchema, testSchemaName, truncateAll } from '../support/db';

jest.setTimeout(30_000);

const SCHEMA = testSchemaName('notifications_repo');

let pool: Pool;
let repo: NotificationsRepository;

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  await applyForwardMigration(pool);
  repo = new NotificationsRepository(pool);
});

afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

afterEach(async () => {
  await truncateAll(pool);
});

function draft(key: string, overrides: Partial<NotificationDraft> = {}): NotificationDraft {
  return {
    kind: 'attention',
    dedupeKey: key,
    title: `title ${key}`,
    body: `body ${key}`,
    target: { type: 'video', awemeId: '7300000000000000001' },
    ...overrides,
  };
}

/** A repository whose statements run on one checked-out client. */
function onClient(client: PoolClient): NotificationsRepository {
  return new NotificationsRepository({ query: client.query.bind(client) });
}

async function count(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM notifications');
  return rows[0].n;
}

/** Inserts a row with a chosen `created_at`, bypassing the repository. */
async function seed(key: string, createdAt: string, readAt: string | null = null): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref, created_at, read_at)
     VALUES ('attention', $1, $1, 'video', '1', $2, $3) RETURNING id`,
    [key, createdAt, readAt],
  );
  return rows[0].id;
}

async function waitUntilBlockedOnLock(pid: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await pool.query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`backend ${pid} never waited on a lock: the two inserts did not overlap`);
}

describe('insert', () => {
  it('maps the draft to a row and returns it', async () => {
    const row = await repo.insert(draft('a', { kind: 'channel_new_video', target: { type: 'channel', secUserId: 'MS4w' } }));
    expect(row).toMatchObject({
      kind: 'channel_new_video',
      dedupeKey: 'a',
      title: 'title a',
      body: 'body a',
      targetType: 'channel',
      targetRef: 'MS4w',
      readAt: null,
      resolvedAt: null,
    });
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it('a second insert with the same dedupe_key returns null and leaves one row', async () => {
    expect(await repo.insert(draft('dup'))).not.toBeNull();
    expect(await repo.insert(draft('dup', { title: 'other' }))).toBeNull();
    expect(await count()).toBe(1);
  });

  it('two inserts that genuinely overlap still make one row: the second waits on the first and then yields null', async () => {
    const a: PoolClient = await pool.connect();
    const b: PoolClient = await pool.connect();
    try {
      const { rows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await a.query('BEGIN');
      const first = await onClient(a).insert(draft('race'));
      expect(first).not.toBeNull();

      // A holds the unique-index entry uncommitted; B must block on it.
      const second = onClient(b).insert(draft('race'));
      await waitUntilBlockedOnLock(rows[0].pid);

      await a.query('COMMIT');
      expect(await second).toBeNull();
    } finally {
      a.release();
      b.release();
    }
    expect(await count()).toBe(1);
  });
});

describe('list', () => {
  it('walks 25 rows with tied created_at newest first, with no duplicate and no gap', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      // Groups of five share one millisecond, so the id tiebreak decides inside a group.
      const at = new Date(Date.UTC(2026, 11, 6, 0, 0, Math.floor(i / 5))).toISOString();
      ids.push(await seed(`k${i}`, at));
    }

    const seen: string[] = [];
    let before: { createdAt: Date; id: string } | undefined;
    for (let page = 0; page < 10; page++) {
      const { items, hasMore } = await repo.list({ limit: 7, before });
      seen.push(...items.map((n) => n.id));
      if (!hasMore) break;
      const last = items[items.length - 1];
      before = { createdAt: last.createdAt, id: last.id };
    }

    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(new Set(seen)).toEqual(new Set(ids));
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM notifications ORDER BY created_at DESC, id DESC');
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('hasMore is false on an exact last page', async () => {
    for (let i = 0; i < 3; i++) await seed(`e${i}`, `2026-12-06T00:00:0${i}Z`);
    expect((await repo.list({ limit: 3 })).hasMore).toBe(false);
    expect((await repo.list({ limit: 2 })).hasMore).toBe(true);
  });
});

describe('read state', () => {
  it('unreadSummary counts every unread row, beyond one page', async () => {
    for (let i = 0; i < 12; i++) await seed(`u${i}`, `2026-12-06T00:00:${String(i).padStart(2, '0')}Z`);
    await seed('r', '2026-12-06T00:01:00Z', '2026-12-06T00:02:00Z');
    expect((await repo.unreadSummary()).count).toBe(12);
  });

  it('markRead sets read_at once; a second call returns the same read_at; an unknown id returns null', async () => {
    const id = await seed('m', '2026-12-06T00:00:00Z');
    const first = await repo.markRead(id);
    expect(first?.readAt).toBeInstanceOf(Date);
    const second = await repo.markRead(id);
    expect(second?.readAt?.getTime()).toBe(first?.readAt?.getTime());
    expect(await repo.markRead('00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('two markRead calls that genuinely overlap both return the committed read_at, never null', async () => {
    const id = await seed('overlap', '2026-12-06T00:00:00Z');
    const a: PoolClient = await pool.connect();
    const b: PoolClient = await pool.connect();
    try {
      const { rows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await a.query('BEGIN');
      const first = await onClient(a).markRead(id);
      const second = onClient(b).markRead(id);
      await waitUntilBlockedOnLock(rows[0].pid);
      await a.query('COMMIT');
      const result = await second;
      expect(result?.readAt).toBeInstanceOf(Date);
      expect(result?.readAt.getTime()).toBe(first?.readAt.getTime());
    } finally {
      a.release();
      b.release();
    }
  });

  it('unreadSummary reports the database clock as as_of', async () => {
    const { rows } = await pool.query<{ now: Date }>('SELECT now()');
    const summary = await repo.unreadSummary();
    expect(summary.count).toBe(0);
    expect(Math.abs(summary.asOf.getTime() - rows[0].now.getTime())).toBeLessThan(5_000);
  });

  it('a row inserted just before unreadSummary is always covered by its as_of', async () => {
    // created_at is rounded to the millisecond on insert; as_of must not land below it
    // when both fall in the same millisecond.
    for (let i = 0; i < 200; i++) {
      await repo.insert(draft(`tight-${i}`));
      const { asOf } = await repo.unreadSummary();
      await repo.markAllRead(asOf);
      expect((await repo.unreadSummary()).count).toBe(0);
    }
  });

  it('markAllRead leaves rows created after as_of unread', async () => {
    await seed('old1', '2026-12-06T00:00:00.000Z');
    await seed('old2', '2026-12-06T00:00:01.000Z');
    const late = await seed('late', '2026-12-06T00:00:01.001Z');
    const updated = await repo.markAllRead(new Date('2026-12-06T00:00:01.000Z'));
    expect(updated).toBe(2);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM notifications WHERE read_at IS NULL');
    expect(rows.map((r) => r.id)).toEqual([late]);
  });

  it('markAllRead does not reach past now() when as_of is in the future', async () => {
    // Relative to the database clock: the host clock can drift from it by tens of ms.
    const { rows } = await pool.query<{ past: Date; future: Date }>(
      `SELECT now() - interval '1 second' AS past, now() + interval '1 hour' AS future`,
    );
    await seed('past', rows[0].past.toISOString());
    await seed('future', rows[0].future.toISOString());
    expect(await repo.markAllRead(new Date(rows[0].future.getTime() + 3_600_000))).toBe(1);
    expect((await repo.unreadSummary()).count).toBe(1);
  });
});

/**
 * A database handle for `NotificationsRepository` that runs `between` after the first
 * notifications read of a list returns and before the next one starts, on the pool's own
 * queries and on any client checked out from it. The next read waits on a gate, so the
 * interleaving happens every run whether the reads go out together or one after another.
 */
function interleaved(between: () => Promise<void>, events: string[], pids: number[] = []): Pool {
  let first = true;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const isRead = (sql: unknown) => typeof sql === 'string' && /^\s*SELECT\b[\s\S]*\bFROM notifications\b/i.test(sql);
  const hook =
    (query: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]): Promise<unknown> => {
      if (!isRead(args[0])) return query(...args);
      if (first) {
        first = false;
        const result = await query(...args);
        events.push('read');
        await between();
        open();
        return result;
      }
      await gate;
      events.push('read');
      return query(...args);
    };
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === 'query') return hook(target.query.bind(target) as (...args: unknown[]) => Promise<unknown>);
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  return {
    query: hook(pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>),
    connect: async () => {
      const client = await pool.connect();
      pids.push((client as unknown as { processID: number }).processID);
      return wrapClient(client);
    },
  } as unknown as Pool;
}

describe('list snapshot', () => {
  it('a row created between the reads of one list is in neither its items nor its count, and read-all with its as_of leaves it unread', async () => {
    await seed('seen', '2026-12-06T00:00:00.000Z');
    const events: string[] = [];
    const db = interleaved(async () => {
      // The database clock moves past the list's as_of millisecond before the row is created,
      // so only the separate-reads gap is tested, not a same-millisecond tie.
      await pool.query('SELECT pg_sleep(0.005)');
      await repo.insert(draft('late'));
      events.push('insert');
    }, events);

    const page = await new NotificationsService(new NotificationsRepository(db)).list({ limit: 50 });

    // The insert committed after one read returned and before the other started.
    expect(events).toEqual(['read', 'insert', 'read']);
    expect(page.items.map((i) => i.title)).toEqual(['seen']);
    expect(page.unread_count).toBe(1);
    await repo.markAllRead(new Date(page.as_of));
    const { rows } = await pool.query<{ dedupe_key: string }>('SELECT dedupe_key FROM notifications WHERE read_at IS NULL');
    expect(rows.map((r) => r.dedupe_key)).toEqual(['late']);
  });

  it('list gives its connection back to the pool, also when a read fails', async () => {
    await seed('one', '2026-12-06T00:00:00.000Z');
    expect((await new NotificationsService(repo).list({ limit: 50 })).unread_count).toBe(1);
    expect(pool.idleCount).toBe(pool.totalCount);

    const pids: number[] = [];
    const failing = interleaved(
      async () => {
        throw new Error('read failed');
      },
      [],
      pids,
    );
    await expect(new NotificationsService(new NotificationsRepository(failing)).list({ limit: 50 })).rejects.toThrow('read failed');
    expect(pool.idleCount).toBe(pool.totalCount);
    // The client went back rolled back, not still inside the read-only transaction: a later
    // BEGIN on it would only warn, and its INSERTs would fail as read-only.
    expect(pids).toHaveLength(1);
    // The pool may hand this check the same client: then it must no longer be read-only; on
    // another client, that backend must be plain idle.
    const { rows } = await pool.query<{ clean: boolean }>(
      `SELECT CASE WHEN pid = pg_backend_pid() THEN current_setting('transaction_read_only') = 'off'
                   ELSE state = 'idle' END AS clean
         FROM pg_stat_activity WHERE pid = $1`,
      [pids[0]],
    );
    expect(rows[0]?.clean).toBe(true);
    expect((await new NotificationsService(repo).list({ limit: 50 })).unread_count).toBe(1);
  });
});

describe('attention keys and resolve', () => {
  it('openAttentionKeys lists unresolved attention rows only', async () => {
    await repo.insert(draft('attention:1:x:g1'));
    await repo.insert(draft('attention:2:x:g1'));
    await repo.insert(draft('channel:1', { kind: 'channel_new_video' }));
    await repo.resolve(['attention:2:x:g1']);
    expect(await repo.openAttentionKeys()).toEqual(['attention:1:x:g1']);
  });

  it('resolve marks an unread row read and keeps the read_at of a row already read', async () => {
    const readAt = '2026-12-01T00:00:00.000Z';
    await seed('unread', '2026-12-06T00:00:00Z');
    await seed('read', '2026-12-06T00:00:00Z', readAt);
    await seed('other', '2026-12-06T00:00:00Z');

    expect(await repo.resolve(['unread', 'read'])).toBe(2);

    const { rows } = await pool.query<{ dedupe_key: string; read_at: Date | null; resolved_at: Date | null }>(
      'SELECT dedupe_key, read_at, resolved_at FROM notifications ORDER BY dedupe_key',
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.dedupe_key, r]));
    expect(byKey.unread.read_at).not.toBeNull();
    expect(byKey.unread.resolved_at).not.toBeNull();
    expect(byKey.read.read_at?.toISOString()).toBe(readAt);
    expect(byKey.read.resolved_at).not.toBeNull();
    expect(byKey.other.read_at).toBeNull();
    expect(byKey.other.resolved_at).toBeNull();
  });

  it('resolve with no keys is a no-op, and a resolved row is not resolved again', async () => {
    await seed('once', '2026-12-06T00:00:00Z');
    expect(await repo.resolve([])).toBe(0);
    expect(await repo.resolve(['once'])).toBe(1);
    expect(await repo.resolve(['once'])).toBe(0);
  });
});
