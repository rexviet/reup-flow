/**
 * How `LanesModule` builds the follow lane from env, without booting `AppModule`:
 * `FOLLOW_POLL_MINUTES=0` must leave the lane out of `LANES` entirely. A lane built
 * with a zero wait would re-poll every followed channel back to back, and a null
 * entry in `LANES` would break the staleness watchdog.
 */
import type { Executor } from '../../src/db/executor';
import { ChannelFollowLane } from '../../src/lanes/channel-follow.lane';
import { followLaneFrom, followLanes } from '../../src/lanes/lanes.module';
import type { INotifiable } from '../../src/notifications/notifiable';
import { fixedEnv } from '../support/fixed-env';

const logger = { error: () => undefined, warn: () => undefined, log: () => undefined };
const db = {} as Executor;
const parser = { fetchUserPostPage: async () => ({ awemeList: [], hasMore: false, maxCursor: 0, statusCode: 0 }) };
const notifiable: INotifiable = { createNotification: async () => null };

const build = (env: Parameters<typeof fixedEnv>[0]) => followLaneFrom(logger, db, parser, notifiable, fixedEnv(env));

describe('follow lane wiring', () => {
  it('builds no lane when FOLLOW_POLL_MINUTES is 0, and LANES then gets no entry for it', () => {
    const lane = build({ FOLLOW_POLL_MINUTES: 0 });
    expect(lane).toBeNull();
    expect(followLanes(lane)).toEqual([]);
  });

  it('builds one lane from the env values otherwise', () => {
    const lane = build({ FOLLOW_POLL_MINUTES: 45, FOLLOW_CHANNEL_GAP_SECONDS: 7, FOLLOW_PAGE_SIZE: 12 });
    expect(lane).toBeInstanceOf(ChannelFollowLane);
    expect(lane!.idleDelayMs).toBe(45 * 60_000);
    expect(followLanes(lane)).toEqual([lane]);
    expect((lane as unknown as { opts: unknown }).opts).toEqual({ pollMs: 45 * 60_000, channelGapMs: 7_000, pageSize: 12 });
  });
});
