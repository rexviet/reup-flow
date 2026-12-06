import { and, asc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm';
import type { Executor } from './executor';
import { collections, jobs, profiles } from './schema';

export interface FollowedChannel {
  secUserId: string;
  /** Name the admin gave the channel's collection; preferred over the Douyin nickname. */
  collectionName: string | null;
  nickname: string | null;
  /** `create_time` of the newest video seen so far; null until the first poll records one. */
  watermark: Date | null;
}

/**
 * Job statuses during which the channel is already being paged by enumerate. The follow
 * poll skips such a channel rather than spend a second request on it; the next poll
 * checks it again.
 */
const ENUMERATE_BUSY = ['pending', 'enumerating'];

/** Followed channels that enumerate is not paging right now. */
export async function listPollableChannels(exec: Executor): Promise<FollowedChannel[]> {
  return exec
    .select({
      secUserId: profiles.secUserId,
      collectionName: collections.name,
      nickname: profiles.nickname,
      watermark: profiles.followWatermark,
    })
    .from(profiles)
    .leftJoin(
      collections,
      and(eq(collections.kind, 'channel'), eq(collections.externalId, profiles.secUserId)),
    )
    .where(
      and(
        eq(profiles.followed, true),
        notExists(
          exec
            .select({ one: sql`1` })
            .from(jobs)
            .where(and(eq(jobs.secUserId, profiles.secUserId), inArray(jobs.status, ENUMERATE_BUSY))),
        ),
      ),
    )
    .orderBy(asc(profiles.secUserId));
}

/**
 * Moves the watermark from `seen` to `next`, but only if it still is `seen` and the
 * channel is still followed. A user who turns follow off and on during the poll resets
 * the watermark to null; writing over that would skip the fresh baseline. Returns
 * whether the write landed.
 */
export async function advanceWatermark(
  exec: Executor,
  secUserId: string,
  seen: Date | null,
  next: Date,
): Promise<boolean> {
  const rows = await exec
    .update(profiles)
    .set({ followWatermark: next })
    .where(
      and(
        eq(profiles.secUserId, secUserId),
        eq(profiles.followed, true),
        seen === null ? isNull(profiles.followWatermark) : eq(profiles.followWatermark, seen),
      ),
    )
    .returning({ secUserId: profiles.secUserId });
  return rows.length > 0;
}
