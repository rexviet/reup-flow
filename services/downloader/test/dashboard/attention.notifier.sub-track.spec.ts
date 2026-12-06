/**
 * The sweep through the real `DashboardService`, `DashboardRepository` and notifications
 * store, over one review_project run with `LOCALIZATION_SUB_TRACK` off and on. Temporal is a
 * fake replaying what `describe()` reports at each sweep: the activity names, the parallel
 * voice batches and, with the flag on, `read_source_subtitles` / `translate_subtitles` beside
 * the voice and `build_review_project_v2` in place of `build_review_project`, as
 * `workflows/video_localization.py` starts them. Each real reason must make exactly one
 * notification, whatever order the parallel activities are listed in, and resolve once gone.
 */
import type { Pool } from 'pg';
import { AttentionNotifier, draftsOf } from '../../src/dashboard/attention.notifier';
import { DashboardRepository } from '../../src/dashboard/dashboard.repository';
import { DashboardService, OPEN_CACHE_MS } from '../../src/dashboard/dashboard.service';
import { NotificationsRepository } from '../../src/notifications/notifications.repository';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { DashboardTemporal } from '../../src/workspace/workspace.dashboard-reader';
import { channelCollection } from '../support/collections';
import { createScratchDatabase, type ScratchDatabase } from '../support/localization-db';

jest.setTimeout(60_000);

const MIN = 60_000;
const STUCK_MINUTES = 30;

/** One pending activity: name, attempt, and how many minutes ago this attempt started. */
type Pending = [name: string, attempt: number, minutesAgo: number];

/** What one sweep sees: the open workflow's pending activities, or the run row it ended with. */
type Moment = { pending: Pending[] } | { run: string };

interface Expected {
  /** Every attention key the run ever made, each once. */
  created: string[];
  /** The keys still open after the last sweep. */
  open: string[];
}

const OFF: Moment[] = [
  // The voice rate is measured beside the ingest and may still retry while the voice is transcribed.
  { pending: [['ingest', 1, 1], ['voice_rate', 1, 1]] },
  { pending: [['voice_rate', 2, 1], ['transcribe', 1, 1], ['detect_subtitles', 1, 1]] },
  { pending: [['transcribe', 2, 1]] },
  { pending: [['transcribe', 3, 1]] },
  { pending: [['localizer_context', 1, 1]] },
  // The voice batches run side by side; one of them is retrying.
  { pending: [['synthesize_segments', 1, 2], ['synthesize_segments', 2, 1]] },
  { pending: [['synthesize_segments', 3, 1], ['synthesize_segments', 1, 3]] },
  { pending: [['build_review_project', 1, 1]] },
  { run: 'needs_human' },
];

const ON: Moment[] = [
  { pending: [['ingest', 1, 1]] },
  // The band is read from the end of the preparation on, beside the voice.
  { pending: [['read_source_subtitles', 1, 2], ['complete_transcript', 2, 1]] },
  { pending: [['localizer_context', 1, 1], ['read_source_subtitles', 2, 1]] },
  { pending: [['read_source_subtitles', 3, 1], ['localizer_context', 1, 2]] },
  // The translation starts after the read, while the voice is being made.
  {
    pending: [
      ['synthesize_segments', 1, 2],
      ['translate_subtitles', 1, 1],
      ['synthesize_segments', 2, 1],
    ],
  },
  // Still waiting in the llm queue: `atMs` is when it was scheduled, as no attempt has started
  // (a started attempt ends at the 30-minute start-to-close timeout).
  { pending: [['translate_subtitles', 1, STUCK_MINUTES + 1]] },
  { pending: [['build_review_project_v2', 1, 1]] },
  // A subtitle line a person must look at hands the run over as needing review.
  { run: 'needs_human' },
];

/** The subtitle track fails for good: `_raise_sub_failure` ends the run, recorded as failed. */
const ON_SUB_FAILS: Moment[] = [
  { pending: [['read_source_subtitles', 1, 2], ['complete_transcript', 1, 1]] },
  { pending: [['synthesize_segments', 1, 1], ['translate_subtitles', 2, 1]] },
  { pending: [['translate_subtitles', 3, 1], ['synthesize_segments', 1, 2]] },
  { run: 'failed' },
];

const key = (aweme: string, rest: string) => `attention:${aweme}:${rest}`;

const CASES: Array<[string, string, Moment[], (aweme: string) => Expected]> = [
  [
    'LOCALIZATION_SUB_TRACK=false',
    '7300000000000000101',
    OFF,
    (a) => ({
      created: [
        key(a, 'retrying:g1:voice_rate'),
        key(a, 'retrying:g1:transcribe'),
        key(a, 'retrying:g1:synthesize_segments'),
        key(a, 'needs_human:g1'),
      ],
      open: [key(a, 'needs_human:g1')],
    }),
  ],
  [
    'LOCALIZATION_SUB_TRACK=true',
    '7300000000000000102',
    ON,
    (a) => ({
      created: [
        key(a, 'retrying:g1:complete_transcript'),
        key(a, 'retrying:g1:read_source_subtitles'),
        key(a, 'retrying:g1:synthesize_segments'),
        key(a, 'stuck:g1:translate_subtitles'),
        key(a, 'needs_human:g1'),
      ],
      open: [key(a, 'needs_human:g1')],
    }),
  ],
  [
    'LOCALIZATION_SUB_TRACK=true, the subtitle track fails',
    '7300000000000000103',
    ON_SUB_FAILS,
    (a) => ({
      created: [key(a, 'retrying:g1:translate_subtitles'), key(a, 'run_failed:g1')],
      open: [key(a, 'run_failed:g1')],
    }),
  ],
];

let scratch: ScratchDatabase;
let pool: Pool;

beforeAll(async () => {
  scratch = await createScratchDatabase();
  pool = scratch.pool;
  await pool.query(`INSERT INTO profiles (sec_user_id, nickname) VALUES ('chS', 'Kênh S')`);
});
afterAll(() => scratch.drop());

async function keysOf(aweme: string): Promise<Array<{ key: string; resolved: boolean }>> {
  const { rows } = await pool.query<{ dedupe_key: string; resolved: boolean }>(
    `SELECT dedupe_key, resolved_at IS NOT NULL AS resolved FROM notifications
      WHERE dedupe_key LIKE $1 ORDER BY created_at, dedupe_key`,
    [`attention:${aweme}:%`],
  );
  return rows.map((r) => ({ key: r.dedupe_key, resolved: r.resolved }));
}

it.each(CASES)('%s: one notification per real reason, resolved once it is gone', async (_mode, aweme, moments, expect_) => {
  await pool.query(
    `INSERT INTO videos (aweme_id, sec_user_id, create_time, status, collection_id)
     VALUES ($1, 'chS', now(), 'done', $2)`,
    [aweme, await channelCollection(pool, 'chS')],
  );
  await pool.query(
    `INSERT INTO localization_outbox (aweme_id, generation, state, dispatched_at, workflow_id)
     VALUES ($1, 1, 'dispatched', now(), $2)`,
    [aweme, `video-${aweme}-g1`],
  );

  let nowMs = Date.now();
  let moment: Moment = moments[0];
  const temporal: DashboardTemporal = {
    listOpenLocalizationIds: async () =>
      'pending' in moment ? [{ workflowId: `video-${aweme}-g1`, startedAtMs: nowMs - 60 * MIN }] : [],
    workflowStatus: async () => ('pending' in moment ? 'running' : 'closed'),
    pendingActivities: async () =>
      'pending' in moment
        ? moment.pending.map(([name, attempt, minutesAgo], i) => ({
            activityId: String(i + 1),
            name,
            attempt,
            atMs: nowMs - minutesAgo * MIN,
          }))
        : [],
    inspect: async () => null,
  };
  const notifications = new NotificationsService(new NotificationsRepository(pool));
  const dashboard = new DashboardService(new DashboardRepository(pool), temporal, STUCK_MINUTES, () => nowMs);
  const notifier = new AttentionNotifier(dashboard, notifications, notifications, 0);

  for (const m of moments) {
    moment = m;
    if ('run' in m) {
      await pool.query(
        `INSERT INTO localization.runs (aweme_id, generation, workflow_id, status) VALUES ($1, 1, $2, $3)`,
        [aweme, `video-${aweme}-g1`, m.run],
      );
    }
    // Past the open-workflow cache, so every sweep reads the moment it is given.
    nowMs += OPEN_CACHE_MS + 1;
    const current = draftsOf(await dashboard.attention()).map((d) => d.dedupeKey).filter((k) => k.startsWith(`attention:${aweme}:`));
    // Two sweeps per moment: a reason that holds stays open, is not made again, and the
    // open keys are exactly the reasons this moment has.
    for (let sweep = 0; sweep < 2; sweep++) {
      expect(await notifier.tick()).toBe('ran');
      const open = (await keysOf(aweme)).filter((k) => !k.resolved).map((k) => k.key);
      expect(open.sort()).toEqual([...new Set(current)].sort());
    }
  }

  const expected = expect_(aweme);
  const rows = await keysOf(aweme);
  expect(rows.map((r) => r.key).sort()).toEqual([...expected.created].sort());
  expect(rows.filter((r) => !r.resolved).map((r) => r.key)).toEqual(expected.open);
});
