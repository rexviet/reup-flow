import type { Executor } from '../db/executor';
import { advanceWatermark, listPollableChannels, type FollowedChannel } from '../db/follow.repository';
import type { INotifiable, NotificationDraft } from '../notifications/notifiable';
import { toVideoUpsert, type MappedAweme } from '../parser/aweme.mapper';
import type { PostPageSource } from './enumerate.lane';
import { LaneRunner, type LaneLogger, type TickOutcome } from './lane.runner';
import { sleep } from './sleep';

/** Longest notification body, in characters, cut from the video's caption. */
export const FOLLOW_BODY_MAX_CHARS = 120;

const AWEME_ID = /^\d+$/;

/** Room for one parser call (and a Postgres round trip) on top of the longest wait. */
export const FOLLOW_STALE_MARGIN_MS = 5 * 60_000;

export interface ChannelFollowOptions {
  /** `FOLLOW_POLL_MINUTES`, in ms: the wait after one poll of every channel. */
  pollMs: number;
  /** `FOLLOW_CHANNEL_GAP_SECONDS`, in ms: the wait between two channels of one poll. */
  channelGapMs: number;
  /** `FOLLOW_PAGE_SIZE`: items asked for on each channel's first page. */
  pageSize: number;
}

/**
 * The follow lane: every `pollMs`, asks for the first page of each followed channel and
 * raises one notification per video newer than the channel's watermark.
 *
 * One instance only, and one request per channel spaced `channelGapMs` apart: it spends
 * the same per-IP Douyin budget as enumerate (same parser, same cookie). A channel that
 * enumerate is paging right now is skipped until the next poll.
 *
 * The watermark is the newest `create_time` seen. The first poll after follow is turned
 * on only records it, so following a channel does not flood the dashboard with its
 * back catalogue. A pinned video sits first on the page but keeps its old `create_time`,
 * so it never passes the watermark.
 *
 * Writes nothing but notifications and the watermark: no job, no `videos` row.
 */
export class ChannelFollowLane extends LaneRunner {
  readonly name = 'channel-follow';
  readonly idleDelayMs: number;
  /**
   * The base window (5 min) is shorter than the wait between polls, so the watchdog
   * would call this lane stale on every wait. The lane marks itself alive after each
   * channel, so the longest quiet stretch is one wait (the poll interval or a channel
   * gap) plus one parser call; the window is that plus a 5-minute margin, whatever the
   * number of followed channels.
   */
  override readonly staleAfterMs: number;

  constructor(
    logger: LaneLogger,
    private readonly db: Executor,
    private readonly parser: PostPageSource,
    private readonly notifiable: INotifiable,
    private readonly opts: ChannelFollowOptions,
  ) {
    super(logger);
    this.idleDelayMs = opts.pollMs;
    this.staleAfterMs = opts.pollMs + opts.channelGapMs + FOLLOW_STALE_MARGIN_MS;
  }

  /**
   * One poll of every followed channel. A channel that fails -- refused page, parser
   * error, a notification that would not save -- is logged and left with its watermark
   * as it was, and the poll moves on to the next channel. Only a failure to list the
   * channels fails the tick.
   */
  async runOnce(signal: AbortSignal): Promise<TickOutcome> {
    const channels = await listPollableChannels(this.db);
    for (const [i, channel] of channels.entries()) {
      if (i > 0) await sleep(this.opts.channelGapMs, signal);
      if (signal.aborted) break;
      try {
        await this.poll(channel);
      } catch (err: unknown) {
        this.logger.warn(
          `lane ${this.name}: channel ${channel.secUserId} poll failed; watermark kept, ` +
            `retrying next poll: ${describe(err)}`,
        );
      }
      this.markAlive();
    }
    return 'idle';
  }

  private async poll(channel: FollowedChannel): Promise<void> {
    const page = await this.parser.fetchUserPostPage(channel.secUserId, 0, this.opts.pageSize);

    // Enumerate's structural blocked signal: an empty list that still claims more pages
    // means the cookie is being refused. An empty list without `has_more` is a channel
    // with no videos, and there is nothing to record either way.
    if (page.awemeList.length === 0 && page.hasMore) {
      this.logger.warn(
        `lane ${this.name}: channel ${channel.secUserId} page came back empty while still ` +
          `reporting more pages (cookie refused / blocked); watermark kept, retrying next poll`,
      );
      return;
    }

    const videos = page.awemeList
      .map((item) => toVideoUpsert(item, channel.secUserId))
      // Image posts have no video to watch; a non-numeric id cannot name a video URL.
      .filter((v): v is MappedAweme => v !== null && v.status !== 'skipped' && AWEME_ID.test(v.awemeId));
    if (channel.watermark === null) {
      // First poll: record where the channel is. A channel with no usable video yet
      // starts from now, so its first video later on is news rather than a baseline.
      const baseline = videos.length > 0 ? newestOf(videos) : new Date(Math.floor(Date.now() / 1000) * 1000);
      await advanceWatermark(this.db, channel.secUserId, null, baseline);
      return;
    }
    if (videos.length === 0) return;

    const newest = newestOf(videos);

    const seen = channel.watermark;
    const fresh = videos
      .filter((v) => v.createTime.getTime() > seen.getTime())
      .sort((a, b) => a.createTime.getTime() - b.createTime.getTime());
    if (fresh.length === 0) return;

    // Oldest first, so the newest video is also the newest notification. The watermark
    // moves only after every one of them saved: a failure leaves it, the next poll tries
    // the whole batch again, and `dedupe_key` drops the ones already saved.
    for (const video of fresh) {
      await this.notifiable.createNotification(this.draftOf(channel, video));
    }
    const moved = await advanceWatermark(this.db, channel.secUserId, seen, newest);
    this.logger.log(
      `lane ${this.name}: channel ${channel.secUserId} has ${fresh.length} new video(s)` +
        (moved ? '' : '; follow was reset during the poll, so the watermark was left to the next poll'),
    );
  }

  private draftOf(channel: FollowedChannel, video: MappedAweme): NotificationDraft {
    const name = channel.collectionName ?? channel.nickname ?? video.authorNickname ?? channel.secUserId;
    return {
      kind: 'channel_new_video',
      dedupeKey: `new_video:${video.awemeId}`,
      title: `Video mới từ ${dropNul(name)}`,
      body: clip(dropNul(video.desc ?? ''), FOLLOW_BODY_MAX_CHARS),
      target: { type: 'external', url: `https://www.douyin.com/video/${video.awemeId}` },
    };
  }
}

function newestOf(videos: MappedAweme[]): Date {
  return new Date(Math.max(...videos.map((v) => v.createTime.getTime())));
}

/**
 * Postgres `text` rejects U+0000. One caption carrying it would fail that video's
 * notification on every poll and pin the channel's watermark below it for good.
 */
function dropNul(text: string): string {
  return text.replaceAll('\u0000', '');
}

/** Cuts `text` to at most `max` characters (code points, so no emoji is split in half). */
function clip(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
