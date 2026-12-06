import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { INotifiable, NotificationDraft } from '../notifications/notifiable';
import type { NotificationsService } from '../notifications/notifications.service';
import type { Sources } from './dashboard.service';
import type { AttentionItem } from './dashboard.stage';

/** The part of `DashboardService.attention()` the sweep reads. */
export interface AttentionSnapshot {
  jobs: Array<{ id: string; sec_user_id: string; channel: string | null; status: string; reason: string; action: string }>;
  items: Array<{ aweme_id: string; channel: string | null; current_gen: number | null; attention: AttentionItem[] }>;
  sources: Sources;
  /** False when some open workflow's activities could not be read. */
  complete: boolean;
}

export interface AttentionSource {
  attention(): Promise<AttentionSnapshot>;
}

export type AttentionResolver = Pick<NotificationsService, 'openAttentionKeys' | 'resolve'>;

export type TickResult = 'ran' | 'skipped' | 'failed';

const log = new Logger('AttentionNotifier');

function bodyOf(action: string, channel: string | null): string {
  return channel ? `${action} Kênh: ${channel}.` : action;
}

/**
 * Shown on the dashboard but never notified: `dirty` holds while the admin is editing in
 * Studio, so a notification would only echo what they are doing. An open one resolves on
 * the next complete sweep, because its key is no longer seen.
 */
const NOT_NOTIFIED: ReadonlySet<string> = new Set(['dirty']);

/** Codes about one activity: the key names the step, so the same code at another step notifies again. */
const PER_STEP: ReadonlySet<string> = new Set(['retrying', 'stuck']);

/**
 * `attention:<aweme_id>:<code>:g<generation>`, plus `:<step>` for `retrying`/`stuck`. A step
 * that is missing or blank keys as `unknown`, so the key stays stable from sweep to sweep.
 */
function videoKeyOf(awemeId: string, gen: number | null, reason: AttentionItem): string {
  const base = `attention:${awemeId}:${reason.code}:g${gen ?? 'none'}`;
  if (!PER_STEP.has(reason.code)) return base;
  return `${base}:${reason.step?.trim() || 'unknown'}`;
}

/** One draft per attention reason: a video reason per generation (and step), a download job per status. */
export function draftsOf(snapshot: AttentionSnapshot): NotificationDraft[] {
  const drafts: NotificationDraft[] = [];
  for (const item of snapshot.items) {
    for (const reason of item.attention) {
      if (NOT_NOTIFIED.has(reason.code)) continue;
      drafts.push({
        kind: 'attention',
        dedupeKey: videoKeyOf(item.aweme_id, item.current_gen, reason),
        title: reason.reason,
        body: bodyOf(reason.action, item.channel),
        target: { type: 'video', awemeId: item.aweme_id },
      });
    }
  }
  for (const job of snapshot.jobs) {
    drafts.push({
      kind: 'attention',
      dedupeKey: `attention:job:${job.id}:${job.status}`,
      title: job.reason,
      body: bodyOf(job.action, job.channel),
      target: { type: 'channel', secUserId: job.sec_user_id },
    });
  }
  return drafts;
}

/**
 * Turns the dashboard's attention result into stored notifications on a timer: a new
 * reason creates one (deduplicated by key, so several instances may sweep at once), a
 * reason that went away resolves the old one. Resolve runs only when every source was
 * read, because a source that is down makes attention look empty.
 */
export class AttentionNotifier implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<TickResult>;

  constructor(
    private readonly source: AttentionSource,
    private readonly notifiable: INotifiable,
    private readonly resolver: AttentionResolver,
    private readonly intervalMs: number,
  ) {}

  onModuleInit(): void {
    if (this.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  /** Stops the timer and waits for a sweep in flight, so shutdown does not cut it off. */
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One timer tick: skipped while the previous sweep still runs; a failure is logged. */
  tick(): Promise<TickResult> {
    if (this.running) {
      // Normal for an occasional slow sweep; repeated, it means one is hung.
      log.warn('attention sweep skipped: the previous sweep is still running');
      return Promise.resolve('skipped');
    }
    this.running = this.sweep()
      .then((): TickResult => 'ran')
      .catch((err: unknown): TickResult => {
        log.warn(`attention sweep failed: ${err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error'}`);
        return 'failed';
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  async sweep(): Promise<void> {
    // Open keys are read before attention: a key another instance opens while this
    // sweep runs is then never resolved from this sweep's older view.
    const open = await this.resolver.openAttentionKeys();
    const snapshot = await this.source.attention();
    const drafts = draftsOf(snapshot);
    for (const draft of drafts) {
      try {
        await this.notifiable.createNotification(draft);
      } catch (err) {
        log.warn(
          `attention notification ${draft.dedupeKey} not created: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
    }
    // A source that could not be read (or an open workflow whose activities could not)
    // makes reasons look gone; resolving then would close them for good.
    if (snapshot.sources.postgres !== 'ok' || snapshot.sources.temporal !== 'ok' || !snapshot.complete) return;
    const seen = new Set(drafts.map((d) => d.dedupeKey));
    const cleared = open.filter((key) => !seen.has(key));
    if (cleared.length > 0) await this.resolver.resolve(cleared);
  }
}
