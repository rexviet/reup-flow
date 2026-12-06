/**
 * `ChannelFollowLane` -- polls the first page of every followed channel and turns
 * videos newer than the channel's watermark into notifications.
 *
 * Runs against the real migration on the dedicated test Postgres, with the real
 * `NotificationsService` behind `INotifiable` so dedupe is the database's. The
 * parser is a scripted double whose pages are built from the real enumerate
 * fixture, and it fails the two ways the real one does: an HTTP 200 page that is
 * empty while still claiming `has_more` (the cookie is refused), and a thrown
 * `ParserError`.
 */
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import { collections, jobs, profiles, type Notification } from '../../src/db/schema';
import { ChannelFollowLane, FOLLOW_STALE_MARGIN_MS } from '../../src/lanes/channel-follow.lane';
import type { Aweme, UserPostPage } from '../../src/parser/parser.client';
import { ParserRejectedError, ParserUnavailableError } from '../../src/parser/parser.errors';
import type { INotifiable, NotificationDraft } from '../../src/notifications/notifiable';
import { NotificationsRepository } from '../../src/notifications/notifications.repository';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { imagePostAweme, mixPageItems, MIX_PAGE_CHANNEL } from '../support/aweme-fixtures';
import {
  applyForwardMigration,
  createEmptySchema,
  createTestPool,
  dropSchema,
  testDb,
  testSchemaName,
  truncateAll,
} from '../support/db';

jest.setTimeout(30_000);

const SCHEMA = testSchemaName('channel_follow');
const PAGE_SIZE = 20;
const OTHER = 'MS4wLjABAAAA_follow_other';
const THIRD = 'MS4wLjABAAAA_follow_third';

let pool: Pool;
let db: ReturnType<typeof testDb>;
let service: NotificationsService;
const logged: string[] = [];

const logger = {
  error: (m: string) => logged.push(`ERROR ${m}`),
  warn: (m: string) => logged.push(`WARN ${m}`),
  log: (m: string) => logged.push(`LOG ${m}`),
};

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  await applyForwardMigration(pool);
  db = testDb(pool);
  service = new NotificationsService(new NotificationsRepository(pool));
});

afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

beforeEach(() => {
  logged.length = 0;
});

afterEach(async () => {
  await truncateAll(pool);
});

/* ---------------------------------------------------------------- pages */

const REAL = mixPageItems();
/** Newest `create_time` on the real page, in seconds. */
const NEWEST = Math.max(...REAL.map((a) => Number(a.create_time)));
const OLDEST = Math.min(...REAL.map((a) => Number(a.create_time)));

/** A real item with its id and time replaced, so it reads as another video. */
function variant(awemeId: string, createTime: number, extra: Record<string, unknown> = {}): Aweme {
  const copy = structuredClone(REAL[0]!) as Aweme;
  return { ...copy, aweme_id: awemeId, create_time: createTime, ...extra };
}

/** Douyin pins a video by putting it first even though it is old. */
const PINNED = variant('7600000000000000001', OLDEST - 86_400, { is_top: 1 });

/** The real page as Douyin serves it for this channel: the pinned video first. */
function realPage(newer: Aweme[] = []): UserPostPage {
  return { awemeList: [PINNED, ...newer, ...REAL], hasMore: true, maxCursor: OLDEST * 1000, statusCode: 0 };
}

const BLOCKED_PAGE: UserPostPage = { awemeList: [], hasMore: true, maxCursor: 0, statusCode: 0 };

type Scripted = UserPostPage | Error | (() => Promise<UserPostPage>);

/** Answers per channel in order, then repeats the last answer. */
class ScriptedParser {
  readonly calls: Array<{ secUserId: string; cursor: number; count: number }> = [];
  private readonly served = new Map<string, number>();

  constructor(private readonly script: Record<string, Scripted[]>) {}

  async fetchUserPostPage(secUserId: string, cursor: number, count: number): Promise<UserPostPage> {
    this.calls.push({ secUserId, cursor, count });
    const answers = this.script[secUserId];
    if (!answers || answers.length === 0) throw new Error(`test parser has no page for ${secUserId}`);
    const n = this.served.get(secUserId) ?? 0;
    this.served.set(secUserId, n + 1);
    const answer = answers[Math.min(n, answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'function') return answer();
    return structuredClone(answer);
  }

  polled(): string[] {
    return this.calls.map((c) => c.secUserId);
  }
}

/** Passes through to the real service, failing the Nth call (1-based) once. */
class FlakyNotifiable implements INotifiable {
  private calls = 0;
  constructor(private readonly failOn: number | null) {}
  async createNotification(draft: NotificationDraft): Promise<Notification | null> {
    this.calls += 1;
    if (this.calls === this.failOn) throw new Error('insert failed');
    return service.createNotification(draft);
  }
}

function laneWith(parser: ScriptedParser, notifiable: INotifiable = service, channelGapMs = 0): ChannelFollowLane {
  return new ChannelFollowLane(logger, db, parser, notifiable, {
    pollMs: 30 * 60_000,
    channelGapMs,
    pageSize: PAGE_SIZE,
  });
}

const run = (lane: ChannelFollowLane, signal = new AbortController().signal) => lane.runOnce(signal);

/* ---------------------------------------------------------------- db helpers */

async function follow(secUserId: string, watermark: Date | null, nickname: string | null = 'Kênh Theo Dõi'): Promise<void> {
  await db.insert(profiles).values({ secUserId, nickname, followed: true, followWatermark: watermark });
}

async function watermarkOf(secUserId: string): Promise<Date | null> {
  const [row] = await db.select().from(profiles).where(eq(profiles.secUserId, secUserId));
  return row!.followWatermark;
}

interface Row {
  dedupe_key: string;
  kind: string;
  title: string;
  body: string;
  target_type: string;
  target_ref: string;
}

async function notifications(): Promise<Row[]> {
  const { rows } = await pool.query<Row>(
    'SELECT dedupe_key, kind, title, body, target_type, target_ref FROM notifications ORDER BY dedupe_key',
  );
  return rows;
}

const secs = (s: number): Date => new Date(s * 1000);
const NEW_1 = variant('7710000000000000001', NEWEST + 600, { desc: 'Tập mới thứ nhất' });
const NEW_2 = variant('7710000000000000002', NEWEST + 1200, { desc: 'x'.repeat(300) });

/* ---------------------------------------------------------------- tests */

describe('ChannelFollowLane', () => {
  it('only records a watermark on the first poll after follow is turned on', async () => {
    await follow(MIX_PAGE_CHANNEL, null);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage()] });

    expect(await run(laneWith(parser))).toBe('idle');

    expect(parser.calls).toEqual([{ secUserId: MIX_PAGE_CHANNEL, cursor: 0, count: PAGE_SIZE }]);
    expect(await notifications()).toEqual([]);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(secs(NEWEST));
  });

  it('notifies each video newer than the watermark once, and skips the old pinned one', async () => {
    await follow(MIX_PAGE_CHANNEL, null);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage(), realPage([NEW_2, NEW_1])] });
    const order: string[] = [];
    const recording: INotifiable = {
      createNotification: (draft) => {
        order.push(draft.dedupeKey);
        return service.createNotification(draft);
      },
    };
    const lane = laneWith(parser, recording);

    await run(lane);
    await run(lane);

    // Saved oldest first, so the newest video is the newest notification.
    expect(order).toEqual(['new_video:7710000000000000001', 'new_video:7710000000000000002']);
    const rows = await notifications();
    expect(rows.map((r) => r.dedupe_key)).toEqual(['new_video:7710000000000000001', 'new_video:7710000000000000002']);
    expect(rows[0]).toEqual({
      dedupe_key: 'new_video:7710000000000000001',
      kind: 'channel_new_video',
      title: 'Video mới từ Kênh Theo Dõi',
      body: 'Tập mới thứ nhất',
      target_type: 'external',
      target_ref: 'https://www.douyin.com/video/7710000000000000001',
    });
    expect([...rows[1]!.body].length).toBeLessThanOrEqual(120);
    expect(rows[1]!.body.startsWith('xxx')).toBe(true);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(secs(NEWEST + 1200));

    // The same page again: nothing new.
    await run(lane);
    expect(await notifications()).toHaveLength(2);
  });

  it('names the channel from the video author when the profile has no nickname', async () => {
    await follow(MIX_PAGE_CHANNEL, secs(NEWEST), null);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage([NEW_1])] });

    await run(laneWith(parser));

    expect((await notifications()).map((r) => r.title)).toEqual(['Video mới từ IM-薛珍珠']);
  });

  it('names the channel from its collection name before the Douyin nickname', async () => {
    await follow(MIX_PAGE_CHANNEL, secs(NEWEST));
    await db.insert(collections).values({
      kind: 'channel',
      externalId: MIX_PAGE_CHANNEL,
      secUserId: MIX_PAGE_CHANNEL,
      name: 'Bếp nhà Thất',
    });
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage([NEW_1])] });

    await run(laneWith(parser));

    expect((await notifications()).map((r) => r.title)).toEqual(['Video mới từ Bếp nhà Thất']);
  });

  it('skips image posts and items with no readable create_time', async () => {
    await follow(MIX_PAGE_CHANNEL, secs(NEWEST));
    const image = { ...imagePostAweme(0), aweme_id: '7720000000000000001', create_time: NEWEST + 50 };
    const timeless = variant('7720000000000000002', NEWEST + 60, { create_time: undefined });
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage([image, timeless, NEW_1])] });

    await run(laneWith(parser));

    expect((await notifications()).map((r) => r.dedupe_key)).toEqual(['new_video:7710000000000000001']);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(secs(NEWEST + 600));
  });

  it('leaves the watermark alone on a blocked page or a parser error, and still polls the next channel', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    await follow(OTHER, mark);
    await follow(THIRD, mark);
    const parser = new ScriptedParser({
      [MIX_PAGE_CHANNEL]: [BLOCKED_PAGE],
      [OTHER]: [new ParserRejectedError(400, 'An error occurred.')],
      [THIRD]: [realPage([NEW_1])],
    });

    await run(laneWith(parser));

    expect(parser.polled().sort()).toEqual([MIX_PAGE_CHANNEL, OTHER, THIRD].sort());
    expect((await notifications()).map((r) => r.dedupe_key)).toEqual(['new_video:7710000000000000001']);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(mark);
    expect(await watermarkOf(OTHER)).toEqual(mark);
    expect(await watermarkOf(THIRD)).toEqual(secs(NEWEST + 600));
    expect(logged.some((l) => l.startsWith('WARN') && l.includes(MIX_PAGE_CHANNEL) && /blocked|chặn|refused/i.test(l))).toBe(true);
    expect(logged.some((l) => l.includes(OTHER))).toBe(true);
  });

  it('does not record a first watermark from a blocked page or an unreachable parser', async () => {
    await follow(MIX_PAGE_CHANNEL, null);
    await follow(OTHER, null);
    const parser = new ScriptedParser({
      [MIX_PAGE_CHANNEL]: [BLOCKED_PAGE],
      [OTHER]: [new ParserUnavailableError('parser timed out')],
    });

    await run(laneWith(parser));

    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toBeNull();
    expect(await watermarkOf(OTHER)).toBeNull();
    expect(await notifications()).toEqual([]);
  });

  it('keeps the watermark when a notification fails mid-channel, and the next poll fills the gap without duplicates', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage([NEW_2, NEW_1])] });

    await run(laneWith(parser, new FlakyNotifiable(2)));
    expect((await notifications()).map((r) => r.dedupe_key)).toEqual(['new_video:7710000000000000001']);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(mark);

    await run(laneWith(parser));
    expect((await notifications()).map((r) => r.dedupe_key)).toEqual([
      'new_video:7710000000000000001',
      'new_video:7710000000000000002',
    ]);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(secs(NEWEST + 1200));
  });

  it('skips a channel with a pending or enumerating job, but not one whose job finished', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    await follow(OTHER, mark);
    await follow(THIRD, mark);
    await db.insert(jobs).values([
      { secUserId: MIX_PAGE_CHANNEL, status: 'enumerating' },
      { secUserId: OTHER, status: 'pending' },
      { secUserId: THIRD, status: 'completed' },
    ]);
    const parser = new ScriptedParser({ [THIRD]: [realPage([NEW_1])] });

    await run(laneWith(parser));

    expect(parser.polled()).toEqual([THIRD]);
  });

  it('does not poll channels that are not followed', async () => {
    await db.insert(profiles).values({ secUserId: OTHER, followed: false });
    const parser = new ScriptedParser({});

    expect(await run(laneWith(parser))).toBe('idle');
    expect(parser.calls).toEqual([]);
  });

  it('does not overwrite a watermark that follow was re-enabled over during the poll', async () => {
    await follow(MIX_PAGE_CHANNEL, secs(NEWEST));
    const parser = new ScriptedParser({
      [MIX_PAGE_CHANNEL]: [
        async () => {
          // The user turns follow off and on while the request is in flight.
          await db.update(profiles).set({ followWatermark: null }).where(eq(profiles.secUserId, MIX_PAGE_CHANNEL));
          return realPage([NEW_1]);
        },
      ],
    });

    await run(laneWith(parser));

    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toBeNull();
  });

  it('stops at once when shut down while waiting between two channels', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    await follow(OTHER, mark);
    const aborter = new AbortController();
    const parser = new ScriptedParser({
      [MIX_PAGE_CHANNEL]: [realPage()],
      [OTHER]: [realPage()],
    });
    const lane = laneWith(parser, service, 60_000);

    const started = Date.now();
    const tick = run(lane, aborter.signal);
    while (parser.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    aborter.abort();
    await tick;

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(parser.calls).toHaveLength(1);
  });

  it('waits the configured gap between channels', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    await follow(OTHER, mark);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage()], [OTHER]: [realPage()] });

    const started = Date.now();
    await run(laneWith(parser, service, 300));

    expect(parser.calls).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
  });

  it('polls at the configured cadence and is not reported stale while it waits for the next poll', () => {
    const lane = laneWith(new ScriptedParser({}), service, 7_000);
    expect(lane.name).toBe('channel-follow');
    expect(lane.idleDelayMs).toBe(30 * 60_000);
    expect(lane.staleAfterMs).toBe(30 * 60_000 + 7_000 + FOLLOW_STALE_MARGIN_MS);
  });

  it('marks itself alive after each channel, so a long poll is not reported stale', async () => {
    const mark = secs(NEWEST);
    await follow(MIX_PAGE_CHANNEL, mark);
    await follow(OTHER, mark);
    const lane = laneWith(new ScriptedParser({ [MIX_PAGE_CHANNEL]: [realPage()], [OTHER]: [realPage()] }));
    const beats: Array<Date | null> = [];
    const parser = lane as unknown as { parser: ScriptedParser };
    const real = parser.parser.fetchUserPostPage.bind(parser.parser);
    parser.parser.fetchUserPostPage = async (...args) => {
      beats.push(lane.lastTickAt);
      return real(...args);
    };

    await run(lane);

    // Before the first channel nothing has ticked; before the second, the first marked it.
    expect(beats[0]).toBeNull();
    expect(beats[1]).toBeInstanceOf(Date);
  });

  it('starts an empty channel from now, so its first video later is news', async () => {
    await follow(MIX_PAGE_CHANNEL, null);
    const empty: UserPostPage = { awemeList: [], hasMore: false, maxCursor: 0, statusCode: 0 };
    const later = variant('7730000000000000001', Math.floor(Date.now() / 1000) + 3_600);
    const parser = new ScriptedParser({ [MIX_PAGE_CHANNEL]: [empty, { ...empty, awemeList: [later] }] });
    const lane = laneWith(parser);

    await run(lane);
    const baseline = await watermarkOf(MIX_PAGE_CHANNEL);
    expect(baseline).not.toBeNull();
    expect(Math.abs(baseline!.getTime() - Date.now())).toBeLessThan(60_000);
    expect(await notifications()).toEqual([]);

    await run(lane);
    expect((await notifications()).map((r) => r.dedupe_key)).toEqual(['new_video:7730000000000000001']);
  });

  it('drops NUL characters Postgres would reject, instead of failing the video on every poll', async () => {
    await follow(MIX_PAGE_CHANNEL, secs(NEWEST));
    const parser = new ScriptedParser({
      [MIX_PAGE_CHANNEL]: [realPage([variant('7740000000000000001', NEWEST + 5, { desc: 'a\u0000b' })])],
    });

    await run(laneWith(parser));

    expect(await notifications()).toMatchObject([{ body: 'ab' }]);
    expect(await watermarkOf(MIX_PAGE_CHANNEL)).toEqual(secs(NEWEST + 5));
  });
});
