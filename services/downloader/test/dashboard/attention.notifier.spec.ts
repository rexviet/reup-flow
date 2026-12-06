/**
 * `AttentionNotifier` turns the dashboard's attention result into stored notifications,
 * against the real migration on the dedicated test Postgres. The attention source is a
 * fixed fake; `INotifiable` and resolve go through the real `NotificationsService`.
 */
import type { Pool } from 'pg';
import { AttentionNotifier, type AttentionSnapshot, type AttentionSource } from '../../src/dashboard/attention.notifier';
import { NotificationsRepository } from '../../src/notifications/notifications.repository';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { applyForwardMigration, createEmptySchema, createTestPool, dropSchema, testSchemaName, truncateAll } from '../support/db';

jest.setTimeout(30_000);

const SCHEMA = testSchemaName('attention_notifier');

let pool: Pool;
let service: NotificationsService;

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  await applyForwardMigration(pool);
  service = new NotificationsService(new NotificationsRepository(pool));
});

afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

afterEach(async () => {
  await truncateAll(pool);
});

const AWEME = '7300000000000000001';

function snapshot(overrides: Partial<AttentionSnapshot> = {}): AttentionSnapshot {
  return {
    jobs: [],
    items: [
      {
        aweme_id: AWEME,
        channel: 'Kênh A',
        current_gen: 1,
        attention: [{ code: 'run_failed', reason: 'Lượt bản địa hoá thất bại.', action: 'Xem lỗi rồi chạy lại.' }],
      },
    ],
    sources: { postgres: 'ok', temporal: 'ok' },
    complete: true,
    ...overrides,
  };
}

/** A source that returns the queued snapshots in order, then repeats the last one. */
function sourceOf(...snaps: AttentionSnapshot[]): AttentionSource & { calls: number } {
  const src = {
    calls: 0,
    attention: async () => snaps[Math.min(src.calls++, snaps.length - 1)],
  };
  return src;
}

function notifierWith(source: AttentionSource): AttentionNotifier {
  return new AttentionNotifier(source, service, service, 0);
}

interface Row {
  dedupe_key: string;
  kind: string;
  title: string;
  body: string;
  target_type: string;
  target_ref: string;
  read_at: Date | null;
  resolved_at: Date | null;
}

async function rows(): Promise<Row[]> {
  const { rows: r } = await pool.query<Row>(
    'SELECT dedupe_key, kind, title, body, target_type, target_ref, read_at, resolved_at FROM notifications ORDER BY dedupe_key',
  );
  return r;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('AttentionNotifier.sweep', () => {
  it('creates exactly one notification per reason over two sweeps with the same input', async () => {
    const notifier = notifierWith(sourceOf(snapshot()));
    await notifier.sweep();
    await notifier.sweep();

    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      dedupe_key: `attention:${AWEME}:run_failed:g1`,
      kind: 'attention',
      title: 'Lượt bản địa hoá thất bại.',
      target_type: 'video',
      target_ref: AWEME,
      read_at: null,
      resolved_at: null,
    });
    expect(all[0].body).toContain('Xem lỗi rồi chạy lại.');
    expect(all[0].body).toContain('Kênh A');
  });

  it('resolves and marks read a notification whose reason went away', async () => {
    const notifier = notifierWith(sourceOf(snapshot(), snapshot({ items: [] })));
    await notifier.sweep();
    await notifier.sweep();

    const [row] = await rows();
    expect(row.resolved_at).toBeInstanceOf(Date);
    expect(row.read_at).toBeInstanceOf(Date);
  });

  it('keeps a reason that is still present open while resolving the one that cleared', async () => {
    const two = snapshot({
      items: [
        {
          aweme_id: AWEME,
          channel: null,
          current_gen: 1,
          attention: [
            { code: 'run_failed', reason: 'r1', action: 'a1' },
            { code: 'mismatch', reason: 'r2', action: 'a2' },
          ],
        },
      ],
    });
    const one = snapshot({
      items: [{ aweme_id: AWEME, channel: null, current_gen: 1, attention: [{ code: 'mismatch', reason: 'r2', action: 'a2' }] }],
    });
    const notifier = notifierWith(sourceOf(two, one));
    await notifier.sweep();
    await notifier.sweep();

    const byKey = Object.fromEntries((await rows()).map((r) => [r.dedupe_key, r]));
    expect(byKey[`attention:${AWEME}:run_failed:g1`].resolved_at).toBeInstanceOf(Date);
    expect(byKey[`attention:${AWEME}:mismatch:g1`].resolved_at).toBeNull();
    expect(byKey[`attention:${AWEME}:mismatch:g1`].body).toBe('a2');
  });

  it.each([
    ['temporal', { postgres: 'ok', temporal: 'down' }],
    ['postgres', { postgres: 'down', temporal: 'ok' }],
  ] as const)('resolves nothing when %s could not be read', async (_name, sources) => {
    const notifier = notifierWith(sourceOf(snapshot(), snapshot({ items: [], jobs: [], sources })));
    await notifier.sweep();
    await notifier.sweep();

    const [row] = await rows();
    expect(row.resolved_at).toBeNull();
    expect(row.read_at).toBeNull();
  });

  it('resolves nothing when some workflow activities could not be read', async () => {
    const notifier = notifierWith(sourceOf(snapshot(), snapshot({ items: [], complete: false })));
    await notifier.sweep();
    await notifier.sweep();

    const [row] = await rows();
    expect(row.resolved_at).toBeNull();
  });

  it('creates a new notification for a new generation with the same code', async () => {
    const g2 = snapshot();
    g2.items[0] = { ...g2.items[0], current_gen: 2 };
    const notifier = notifierWith(sourceOf(snapshot(), g2));
    await notifier.sweep();
    await notifier.sweep();

    const all = await rows();
    expect(all.map((r) => r.dedupe_key)).toEqual([
      `attention:${AWEME}:run_failed:g1`,
      `attention:${AWEME}:run_failed:g2`,
    ]);
    // g1 is no longer reported: its notification resolves.
    expect(all[0].resolved_at).toBeInstanceOf(Date);
    expect(all[1].resolved_at).toBeNull();
  });

  it('creates a channel-target notification for a failed download job', async () => {
    const notifier = notifierWith(
      sourceOf(
        snapshot({
          items: [],
          jobs: [
            {
              id: 'job-1',
              sec_user_id: 'MS4wLjABAAAA_chan',
              channel: 'Kênh B',
              status: 'blocked',
              reason: 'Job tải bị chặn, thường do cookie Douyin hết hạn.',
              action: 'Đẩy cookie mới rồi chạy lại job.',
            },
          ],
        }),
      ),
    );
    await notifier.sweep();

    const [row] = await rows();
    expect(row).toMatchObject({
      dedupe_key: 'attention:job:job-1:blocked',
      kind: 'attention',
      title: 'Job tải bị chặn, thường do cookie Douyin hết hạn.',
      target_type: 'channel',
      target_ref: 'MS4wLjABAAAA_chan',
    });
    expect(row.body).toContain('Đẩy cookie mới rồi chạy lại job.');
    expect(row.body).toContain('Kênh B');
  });

  it('a video with no generation still gets a stable key', async () => {
    const notifier = notifierWith(
      sourceOf(
        snapshot({
          items: [
            { aweme_id: AWEME, channel: null, current_gen: null, attention: [{ code: 'download_failed', reason: 'r', action: 'a' }] },
          ],
        }),
      ),
    );
    await notifier.sweep();
    await notifier.sweep();
    expect((await rows()).map((r) => r.dedupe_key)).toEqual([`attention:${AWEME}:download_failed:gnone`]);
  });

  it('creates no notification for dirty, and resolves one already open', async () => {
    const dirty = snapshot({
      items: [
        {
          aweme_id: AWEME,
          channel: null,
          current_gen: 1,
          attention: [
            { code: 'dirty', reason: 'Project có thay đổi chưa lưu.', action: 'Lưu project.' },
            { code: 'mismatch', reason: 'r2', action: 'a2' },
          ],
        },
      ],
    });
    // Left by a build that still notified on dirty.
    await pool.query(
      `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref)
       VALUES ('attention', $1, 'dirty', 'video', $2)`,
      [`attention:${AWEME}:dirty:g1`, AWEME],
    );
    await notifierWith(sourceOf(dirty)).sweep();

    const all = await rows();
    expect(all.map((r) => r.dedupe_key)).toEqual([`attention:${AWEME}:dirty:g1`, `attention:${AWEME}:mismatch:g1`]);
    expect(all[0].resolved_at).toBeInstanceOf(Date);
    expect(all[1].resolved_at).toBeNull();
  });

  it.each(['retrying', 'stuck'] as const)('%s at another step of the same generation notifies again', async (code) => {
    const at = (step: string) =>
      snapshot({
        items: [{ aweme_id: AWEME, channel: null, current_gen: 1, attention: [{ code, reason: `r ${step}`, action: 'a', step }] }],
      });
    const notifier = notifierWith(sourceOf(at('transcribe'), snapshot({ items: [] }), at('translate'), at('transcribe')));
    await notifier.sweep();
    await notifier.sweep();
    await notifier.sweep();
    await notifier.sweep();

    const all = await rows();
    expect(all.map((r) => r.dedupe_key)).toEqual([
      `attention:${AWEME}:${code}:g1:transcribe`,
      `attention:${AWEME}:${code}:g1:translate`,
    ]);
    // Back at transcribe: its key resolved earlier, so dedupe keeps it closed (the accepted limit).
    expect(all[0].resolved_at).toBeInstanceOf(Date);
    expect(all[1].resolved_at).toBeInstanceOf(Date);
  });

  it('two steps stuck at once in one generation are two notifications', async () => {
    const both = snapshot({
      items: [
        {
          aweme_id: AWEME,
          channel: null,
          current_gen: 1,
          attention: [
            { code: 'stuck', reason: 'r1', action: 'a', step: 'transcribe' },
            { code: 'stuck', reason: 'r2', action: 'a', step: 'separate_audio' },
          ],
        },
      ],
    });
    await notifierWith(sourceOf(both)).sweep();
    expect((await rows()).map((r) => r.dedupe_key)).toEqual([
      `attention:${AWEME}:stuck:g1:separate_audio`,
      `attention:${AWEME}:stuck:g1:transcribe`,
    ]);
  });

  it.each([undefined, '', '  '])('a retrying reason with step %p keys on "unknown"', async (step) => {
    const snap = snapshot({
      items: [{ aweme_id: AWEME, channel: null, current_gen: 1, attention: [{ code: 'retrying', reason: 'r', action: 'a', step }] }],
    });
    await notifierWith(sourceOf(snap)).sweep();
    expect((await rows()).map((r) => r.dedupe_key)).toEqual([`attention:${AWEME}:retrying:g1:unknown`]);
  });

  it('one draft that fails does not stop the others or the resolve step', async () => {
    const bad = snapshot({
      items: [
        // An empty aweme id is rejected by NotificationsService before any write.
        { aweme_id: '', channel: null, current_gen: 1, attention: [{ code: 'run_failed', reason: 'r', action: 'a' }] },
        { aweme_id: AWEME, channel: null, current_gen: 1, attention: [{ code: 'mismatch', reason: 'r2', action: 'a2' }] },
      ],
    });
    await pool.query(
      `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref)
       VALUES ('attention', 'attention:old:stuck:g1', 'old', 'video', 'old')`,
    );
    await notifierWith(sourceOf(bad)).sweep();

    const byKey = Object.fromEntries((await rows()).map((r) => [r.dedupe_key, r]));
    expect(byKey[`attention:${AWEME}:mismatch:g1`]).toBeDefined();
    expect(byKey['attention:old:stuck:g1'].resolved_at).toBeInstanceOf(Date);
  });

  it('does not resolve channel_new_video notifications', async () => {
    await pool.query(
      `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref)
       VALUES ('channel_new_video', 'follow:x:1', 'new', 'external', 'https://www.douyin.com/video/1')`,
    );
    await notifierWith(sourceOf(snapshot({ items: [] }))).sweep();
    const [row] = await rows();
    expect(row.resolved_at).toBeNull();
  });

  it('does not resolve a notification another instance opened while this sweep read attention', async () => {
    const source: AttentionSource = {
      attention: async () => {
        // Another instance, with a newer view, opens a notification mid-sweep.
        await pool.query(
          `INSERT INTO notifications (kind, dedupe_key, title, target_type, target_ref)
           VALUES ('attention', 'attention:other:stuck:g1', 'other', 'video', 'other')`,
        );
        return snapshot({ items: [] });
      },
    };
    await notifierWith(source).sweep();
    const [row] = await rows();
    expect(row.dedupe_key).toBe('attention:other:stuck:g1');
    expect(row.resolved_at).toBeNull();
  });

  it('two notifiers sweeping at the same time still create one notification per reason', async () => {
    // Both sweeps are held inside attention() until both have entered it, so their
    // inserts run against the table at the same time.
    let entered = 0;
    const bothIn = deferred<void>();
    const release = deferred<void>();
    const held = (): AttentionSource => ({
      attention: async () => {
        entered++;
        if (entered === 2) bothIn.resolve();
        await release.promise;
        return snapshot();
      },
    });
    const a = notifierWith(held());
    const b = notifierWith(held());
    const runs = Promise.all([a.sweep(), b.sweep()]);
    await bothIn.promise;
    expect(entered).toBe(2);
    release.resolve();
    await runs;

    expect(await rows()).toHaveLength(1);
  });
});

describe('AttentionNotifier.tick', () => {
  it('skips a tick while the previous sweep is still running', async () => {
    const entered = deferred<void>();
    const release = deferred<AttentionSnapshot>();
    let calls = 0;
    const source: AttentionSource = {
      attention: () => {
        calls++;
        entered.resolve();
        return release.promise;
      },
    };
    const notifier = notifierWith(source);

    const first = notifier.tick();
    await entered.promise;
    // The first sweep is provably in flight: it entered attention() and is waiting on it.
    const second = await notifier.tick();
    expect(second).toBe('skipped');
    expect(calls).toBe(1);

    release.resolve(snapshot());
    expect(await first).toBe('ran');
    expect(await rows()).toHaveLength(1);

    // Once the first finished, the next tick runs again.
    expect(await notifier.tick()).toBe('ran');
    expect(calls).toBe(2);
  });

  it('logs and swallows a failing sweep, and the next tick runs from scratch', async () => {
    let calls = 0;
    const source: AttentionSource = {
      attention: async () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return snapshot();
      },
    };
    const notifier = notifierWith(source);
    expect(await notifier.tick()).toBe('failed');
    expect(await notifier.tick()).toBe('ran');
    expect(await rows()).toHaveLength(1);
  });
});

describe('AttentionNotifier timer', () => {
  afterEach(() => jest.useRealTimers());

  it('ticks on the interval and stops on destroy', async () => {
    jest.useFakeTimers();
    const notifier = new AttentionNotifier(sourceOf(snapshot()), service, service, 60_000);
    const tick = jest.spyOn(notifier, 'tick').mockResolvedValue('ran');
    notifier.onModuleInit();
    expect(tick).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60_000);
    expect(tick).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    expect(tick).toHaveBeenCalledTimes(2);
    await notifier.onModuleDestroy();
    jest.advanceTimersByTime(180_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('starts no timer when the interval is 0', async () => {
    jest.useFakeTimers();
    const notifier = new AttentionNotifier(sourceOf(snapshot()), service, service, 0);
    const tick = jest.spyOn(notifier, 'tick').mockResolvedValue('ran');
    notifier.onModuleInit();
    jest.advanceTimersByTime(600_000);
    expect(tick).not.toHaveBeenCalled();
    await notifier.onModuleDestroy();
  });

  it('destroy waits for a sweep in flight', async () => {
    const release = deferred<AttentionSnapshot>();
    const entered = deferred<void>();
    const notifier = notifierWith({
      attention: () => {
        entered.resolve();
        return release.promise;
      },
    });
    const run = notifier.tick();
    await entered.promise;
    let destroyed = false;
    const destroy = notifier.onModuleDestroy().then(() => (destroyed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(destroyed).toBe(false);
    release.resolve(snapshot());
    await destroy;
    expect(await run).toBe('ran');
    expect(await rows()).toHaveLength(1);
  });
});
