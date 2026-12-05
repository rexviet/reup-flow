import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { Executor } from '../db/executor';
import { DB, PG_POOL } from '../db/db.module';
import type { DashboardTemporal } from '../workspace/workspace.dashboard-reader';
import { DASHBOARD_TEMPORAL } from '../workspace/workspace.tokens';
import { DashboardRepository, episodeOfVideo, stageFactsOf, type VideoRecord } from './dashboard.repository';
import type { Episode } from './episodes';
import { MEDIA_READER, resolveRenderKey, type MediaReader } from './dashboard.media';
import type { ActionBody, MoveCollectionBody, SetEpisodeBody } from './dashboard.schemas';
import { BYPASSABLE_SKIPS, computeStage, currentGeneration, type OpenGeneration } from './dashboard.stage';
import { localize } from './intake.repository';
import { STORAGE } from '../storage/storage.module';
import { videoKey, type Storage } from '../storage/storage.interface';

export interface ActionSkip {
  aweme_id: string;
  reason: string;
}

export interface ActionResult {
  done: string[];
  skipped: ActionSkip[];
}

const log = new Logger('DashboardActions');

const AWAITING = ['ready_for_review', 'needs_human'];
const TEMPORAL_TIMEOUT_MS = 5000;

/**
 * Every table besides `videos` and the outbox that can hold a row for a video that never ran;
 * a deleted video keeps none of them. The localization tables need a run, which it never had.
 */
const DELETED_WITH_VIDEO = [
  'folder_exports',
  'dashboard_actions',
  'auto_queue_inflight',
  'studio_open_requests',
  'review_decisions',
  'publications',
] as const;

const SKIP = {
  notFound: 'Không có video này.',
  noGeneration: 'Video chưa có lượt xử lý.',
  changed: 'Trạng thái vừa đổi, hãy tải lại.',
  temporalDown: 'Temporal không đọc được',
  rejected: 'Input hỏng, chạy lại không giúp được',
} as const;

/**
 * The file name a saved video gets: `E{episode:02d}-{aweme_id}` when the dashboard numbers it
 * (Douyin's 合集 episode, the description's 第N集/EPnn, or the count after the previous video),
 * else `{aweme_id}` (a compilation of several episodes).
 */
export function fileStemOf(awemeId: string, episode: Episode | null): string {
  return episode?.number != null ? `E${String(episode.number).padStart(2, '0')}-${awemeId}` : awemeId;
}

/** Thrown inside a transaction to roll it back and report why nothing was done. */
class Skip extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs each requested video in its own transaction, with the precondition in the `WHERE`
 * of the write (or under a row lock), so two clicks or two tabs cannot both take effect.
 * Every action targets the current generation computed the same way the read API does.
 */
/** The review bridge's list of queued Studio revoices; a request's result sits beside it. */
const REVOICE_QUEUE_KEY = 'review/bridge-queue.json';

@Injectable()
export class DashboardActionsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(DB) private readonly db: Executor,
    @Inject(DashboardRepository) private readonly repo: Pick<DashboardRepository, 'video'>,
    @Inject(DASHBOARD_TEMPORAL) private readonly temporal: DashboardTemporal,
    // Reads a review project's HEAD; absent (no S3 storage) the scanned status is all there is.
    @Optional() @Inject(MEDIA_READER) private readonly reader: MediaReader | null = null,
    // Removes a deleted video's downloaded file; absent in tests that touch no storage.
    @Optional() @Inject(STORAGE) private readonly storage: Pick<Storage, 'remove'> | null = null,
  ) {}

  /**
   * The revision a review project's HEAD names now, read from storage. `review_status` is a scan
   * that runs once a minute, so for up to a minute after a save or a revoice it names the revision
   * before: approving what it shows would approve a revision the render then refuses as changed.
   * `undefined` when HEAD cannot be read; the caller then has only the scanned status.
   */
  private async readJson(key: string): Promise<unknown> {
    if (this.reader === null) return undefined;
    const object = await this.reader.open(key);
    if (object === null) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of object.body) chunks.push(Buffer.from(chunk as Uint8Array));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  private async liveRevision(projectKey: string | null): Promise<string | undefined> {
    if (projectKey === null) return undefined;
    const head = await this.readJson(projectKey);
    const revision = (head as { revision_id?: unknown } | null | undefined)?.revision_id;
    return typeof revision === 'string' ? revision : undefined;
  }

  /**
   * Whether Studio is still making a voice for this project: a revoice it queued
   * (`review/bridge-queue.json`, kept by the review bridge) that has no result yet. Its
   * revision lands after it finishes, so approving now would approve the one before it.
   */
  private async revoicing(projectKey: string | null): Promise<boolean> {
    if (projectKey === null || !projectKey.endsWith('/head.json')) return false;
    const queue = await this.readJson(REVOICE_QUEUE_KEY);
    if (!Array.isArray(queue)) return false;
    const requests = projectKey.slice(0, -'head.json'.length) + 'requests/';
    for (const key of queue) {
      if (typeof key !== 'string' || !key.startsWith(requests) || !key.endsWith('.json')) continue;
      if ((await this.reader?.open(key.slice(0, -'.json'.length) + '.result.json')) === null) return true;
    }
    return false;
  }

  async run(body: ActionBody): Promise<ActionResult> {
    const ids = [...new Set(body.aweme_ids)];
    const result: ActionResult = { done: [], skipped: [] };
    // Temporal is read at most once per request, and only when an action needs it.
    let open: Promise<Map<string, OpenGeneration[]> | undefined> | undefined;
    const state = { temporalFailed: false };
    const openWorkflows = (): Promise<Map<string, OpenGeneration[]> | undefined> => {
      open ??= withTimeout(this.temporal.listOpenLocalizationIds(), TEMPORAL_TIMEOUT_MS)
        .then((listed) => {
          const byVideo = new Map<string, OpenGeneration[]>();
          for (const { workflowId } of listed) {
            const m = /^video-(\d+)-g(\d+)$/.exec(workflowId);
            if (!m) continue;
            byVideo.set(m[1], [...(byVideo.get(m[1]) ?? []), { generation: Number(m[2]), pending: undefined }]);
          }
          return byVideo;
        })
        .catch((err: unknown) => {
          log.warn(`temporal read failed: ${err instanceof Error ? err.message : 'unknown error'}`);
          return undefined;
        });
      return open;
    };

    for (const awemeId of ids) {
      try {
        const reason = await this.one(body, awemeId, openWorkflows, state);
        if (reason === null) result.done.push(awemeId);
        else result.skipped.push({ aweme_id: awemeId, reason });
      } catch (err) {
        log.error(`${body.action} ${awemeId} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
        result.skipped.push({ aweme_id: awemeId, reason: 'Lỗi hệ thống, thử lại sau.' });
      }
    }
    return result;
  }

  /**
   * Puts videos in a collection by hand. Each is marked `collection_manual`, so enumerate never
   * moves it again; only runs and renders started later use the new collection's settings, and an
   * export already queued keeps the folder it captured. The target is locked against deletion
   * (`FOR KEY SHARE`) for the whole transaction, so it cannot vanish between the check and the move.
   */
  async moveCollection(body: MoveCollectionBody): Promise<ActionResult> {
    const ids = [...new Set(body.aweme_ids)];
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      try {
        const target = await client.query(`SELECT 1 FROM collections WHERE id = $1 FOR KEY SHARE`, [body.collection_id]);
        if (target.rows.length === 0) throw new NotFoundException(`collection ${body.collection_id} not found`);
        // Locks the rows first, so `from` is the collection each video really left.
        const { rows } = await client.query<{ aweme_id: string; from: string }>(
          `WITH old AS (
             SELECT aweme_id, collection_id FROM videos WHERE aweme_id = ANY($1::text[]) FOR UPDATE
           )
           UPDATE videos v SET collection_id = $2, collection_manual = true
             FROM old WHERE v.aweme_id = old.aweme_id
           RETURNING v.aweme_id, old.collection_id AS "from"`,
          [ids, body.collection_id],
        );
        const from = new Map(rows.map((r) => [r.aweme_id, r.from]));
        for (const id of ids) {
          const left = from.get(id);
          if (left === undefined) continue;
          await this.log(client, id, 'move_collection', { from_collection_id: left, to_collection_id: body.collection_id });
        }
        await client.query('COMMIT');
        return {
          done: ids.filter((id) => from.has(id)),
          skipped: ids.filter((id) => !from.has(id)).map((id) => ({ aweme_id: id, reason: SKIP.notFound })),
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } catch (err) {
      if (!(err instanceof NotFoundException)) broken = err instanceof Error ? err : new Error('transaction failed');
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** Sets one video's episode by hand (`extra` stores 0) and logs the change in its history. */
  async setEpisode(body: SetEpisodeBody): Promise<ActionResult> {
    const value = body.episode === 'extra' ? 0 : body.episode;
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      try {
        const { rows } = await client.query<{ from: number | null }>(
          `WITH old AS (SELECT aweme_id, episode_override FROM videos WHERE aweme_id = $1 FOR UPDATE)
           UPDATE videos v SET episode_override = $2 FROM old WHERE v.aweme_id = old.aweme_id
           RETURNING old.episode_override AS "from"`,
          [body.aweme_id, value],
        );
        if (rows.length === 0) throw new NotFoundException(`video ${body.aweme_id} not found`);
        await this.log(client, body.aweme_id, 'set_episode', { from: rows[0].from, to: value });
        await client.query('COMMIT');
        return { done: [body.aweme_id], skipped: [] };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } catch (err) {
      if (!(err instanceof NotFoundException)) broken = err instanceof Error ? err : new Error('transaction failed');
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** `null` means done; a string is why the video was skipped. */
  private async one(
    body: ActionBody,
    awemeId: string,
    openWorkflows: () => Promise<Map<string, OpenGeneration[]> | undefined>,
    state: { temporalFailed: boolean },
  ): Promise<string | null> {
    if (body.action === 'localize') return this.localize(awemeId);
    if (body.action === 'retry_download') return this.retryDownload(awemeId);
    if (body.action === 'delete') return this.deleteQueued(awemeId, openWorkflows);
    // A named generation is saved whether or not it is still the current one.
    if (body.action === 'save_to_folder' && body.generation !== undefined) {
      const generation = body.generation;
      return this.tx((c) => this.saveToFolder(c, awemeId, generation));
    }

    const record = await this.repo.video(awemeId);
    if (!record) return SKIP.notFound;
    const facts = stageFactsOf(record);
    const all = await openWorkflows();
    const open: OpenGeneration[] | undefined = all === undefined ? undefined : (all.get(awemeId) ?? []);
    const openKnown = open !== undefined;
    const gen = currentGeneration(facts, open);
    if (gen === null) return SKIP.noGeneration;
    if (body.generation !== undefined && body.generation !== gen) return SKIP.changed;

    switch (body.action) {
      case 'resume':
        return this.resume(record, gen, openKnown, open ?? [], state);
      case 'bypass_skip':
        return this.bypassSkip(record, gen, openKnown, open ?? [], state);
      case 'rerun':
        return this.rerun(record, gen, openKnown, open ?? [], state);
      case 'approve':
        return this.tx((c) => this.approve(c, awemeId, gen, body));
      case 'return':
        return this.tx((c) => this.returnToEditor(c, awemeId, gen, body));
      case 'rerender':
        return this.tx((c) => this.rerender(c, awemeId, gen));
      case 'mark_published':
      case 'mark_unpublished': {
        const stage = computeStage(facts, open).stage;
        if (stage !== 'rendered' && stage !== 'published') return 'Video chưa render xong.';
        return this.tx((c) => this.publication(c, awemeId, gen, body));
      }
      case 'open_studio':
        return this.tx((c) => this.openStudio(c, awemeId, gen));
      case 'save_to_folder':
        return this.tx((c) => this.saveToFolder(c, awemeId, gen));
      default:
        return 'Thao tác không hợp lệ.';
    }
  }

  private async tx(work: (client: PoolClient) => Promise<void>): Promise<string | null> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      try {
        await work(client);
        await client.query('COMMIT');
        return null;
      } catch (err) {
        await client.query('ROLLBACK');
        if (err instanceof Skip) return err.message;
        throw err;
      }
    } catch (err) {
      broken = err instanceof Error ? err : new Error('transaction failed');
      throw err;
    } finally {
      // A connection that could not even roll back is discarded, not reused.
      client.release(broken);
    }
  }

  private async localize(awemeId: string): Promise<string | null> {
    const r = await localize(this.db, [awemeId]);
    if (r.localized.length > 0) return null;
    const skip = r.skipped[0];
    if (skip?.reason === 'no_outbox_row') return 'Video chưa tải xong.';
    return `Video không ở trạng thái giữ (hiện: ${skip?.state ?? 'không rõ'}).`;
  }

  /**
   * Puts a video whose download failed back in the download lane's queue, with a fresh set of
   * attempts (the same reset the channel-wide retry does). The condition is in the `WHERE`, so a
   * second click, or a video that is already downloading or done, changes nothing. When the
   * download finishes it gets its outbox row the usual way.
   */
  private async retryDownload(awemeId: string): Promise<string | null> {
    return this.tx(async (c) => {
      const moved = await c.query(
        `UPDATE videos
            SET status = 'pending', attempts = 0, last_error = NULL, lease_expires_at = NULL
          WHERE aweme_id = $1 AND status = 'failed'`,
        [awemeId],
      );
      if (moved.rowCount === 1) {
        await this.log(c, awemeId, 'retry_download', {});
        return;
      }
      const now = await c.query<{ status: string }>(`SELECT status FROM videos WHERE aweme_id = $1`, [awemeId]);
      throw new Skip(
        now.rowCount === 0 ? SKIP.notFound : `Video không ở trạng thái tải lỗi (hiện: ${now.rows[0].status}).`,
      );
    });
  }

  /**
   * Deletes a video that is waiting to be localized and was never started, leaving nothing of it:
   * every row that names it (the action log included), then its downloaded file and thumbnail.
   * Only a pending outbox row with no run of any generation qualifies (the condition is in the
   * `WHERE`), so nothing that has begun, or that the starter is starting this instant, is removed.
   */
  private async deleteQueued(
    awemeId: string,
    openWorkflows: () => Promise<Map<string, OpenGeneration[]> | undefined>,
  ): Promise<string | null> {
    const open = await openWorkflows();
    if (open === undefined) return SKIP.temporalDown;
    if ((open.get(awemeId) ?? []).length > 0) return 'Video đang chạy, không xoá được.';
    let secUserId = '';
    const reason = await this.tx(async (c) => {
      const video = await c.query<{ sec_user_id: string }>(
        `SELECT sec_user_id FROM videos WHERE aweme_id = $1 FOR UPDATE`,
        [awemeId],
      );
      if (video.rowCount === 0) throw new Skip(SKIP.notFound);
      secUserId = video.rows[0].sec_user_id;
      const moved = await c.query(
        `DELETE FROM localization_outbox o
          WHERE o.aweme_id = $1 AND o.state = 'pending'
            AND NOT EXISTS (SELECT 1 FROM localization.runs r WHERE r.aweme_id = o.aweme_id)`,
        [awemeId],
      );
      if (moved.rowCount !== 1) throw new Skip('Chỉ xoá được video đang chờ chạy, chưa chạy lần nào.');
      for (const table of DELETED_WITH_VIDEO) {
        await c.query(`DELETE FROM ${table} WHERE aweme_id = $1`, [awemeId]);
      }
      await c.query(`DELETE FROM videos WHERE aweme_id = $1`, [awemeId]);
    });
    if (reason !== null) return reason;
    const files: [string, (() => Promise<void>) | undefined][] = [
      ['file', this.storage ? () => this.storage!.remove(videoKey(secUserId, awemeId)) : undefined],
      ['thumbnail', this.reader?.removeThumbnail ? () => this.reader!.removeThumbnail!(awemeId) : undefined],
    ];
    for (const [what, remove] of files) {
      try {
        await remove?.();
      } catch (err) {
        // The video is gone from the list either way; an object left behind only takes space.
        log.warn(`delete ${awemeId}: ${what} not removed: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
    }
    return null;
  }

  /** `null` when nothing of this generation is running or rendering, else why it cannot be touched. */
  private async noLiveWork(
    record: VideoRecord,
    gen: number,
    openKnown: boolean,
    open: OpenGeneration[],
    state: { temporalFailed: boolean },
  ): Promise<string | null> {
    // One failed describe makes the rest of a bulk request skip at once, not wait 5s each.
    if (!openKnown || state.temporalFailed) return SKIP.temporalDown;
    if (open.length > 0) return 'Workflow đang chạy.';

    let status: Awaited<ReturnType<DashboardTemporal['workflowStatus']>>;
    try {
      status = await withTimeout(this.temporal.workflowStatus(`video-${record.awemeId}-g${gen}`), TEMPORAL_TIMEOUT_MS);
    } catch {
      state.temporalFailed = true;
      return SKIP.temporalDown;
    }
    if (status === 'running') return 'Workflow đang chạy.';
    if (record.renders.some((r) => r.generation === gen && r.state === 'rendering')) {
      return 'Đang render bản cuối.';
    }
    return null;
  }

  /**
   * Goes on from the step that failed instead of starting over. It only puts the outbox row back
   * to `pending` under the same generation; the starter sees that the workflow id already exists
   * as a failed run and has Temporal reset it to the failed step (this service never writes to
   * Temporal). Only a run that recorded `failed` can be gone on from: it keeps the steps that
   * finished, which "Chạy lại" (a new generation) does not.
   */
  private async resume(
    record: VideoRecord,
    gen: number,
    openKnown: boolean,
    open: OpenGeneration[],
    state: { temporalFailed: boolean },
  ): Promise<string | null> {
    const outbox = record.outbox;
    if (!outbox || outbox.state !== 'dispatched') return 'Video không có lần chạy nào để chạy tiếp.';
    if (outbox.generation !== gen) return SKIP.changed;
    const failed = record.runs.some((r) => r.generation === gen && r.status === 'failed');
    if (!failed) return 'Chỉ chạy tiếp được lần chạy đã thất bại.';
    const blocked = await this.noLiveWork(record, gen, openKnown, open, state);
    if (blocked !== null) return blocked;

    return this.tx(async (c) => {
      const moved = await c.query(
        `UPDATE localization_outbox
            SET state = 'pending', next_attempt_at = now(), dispatch_attempts = 0, last_error = NULL
          WHERE aweme_id = $1 AND generation = $2 AND state = 'dispatched'`,
        [record.awemeId, gen],
      );
      if (moved.rowCount !== 1) throw new Skip(SKIP.changed);
      await this.log(c, record.awemeId, 'resume', { generation: gen });
    });
  }

  /**
   * Goes on from a run the localization skipped on purpose (an advertisement, say), with its skip
   * checks set aside. Like "go on" it keeps the generation and only puts the outbox row back to
   * `pending`, now with `bypass_skips`; the starter resets the finished run to the check that
   * skipped it, so what was prepared is kept, and the check lets the video through. A file with
   * no video stream is not a skip that can be set aside.
   */
  private async bypassSkip(
    record: VideoRecord,
    gen: number,
    openKnown: boolean,
    open: OpenGeneration[],
    state: { temporalFailed: boolean },
  ): Promise<string | null> {
    const outbox = record.outbox;
    if (!outbox || outbox.state !== 'dispatched') return 'Video không có lần chạy nào để chạy tiếp.';
    if (outbox.generation !== gen) return SKIP.changed;
    const run = record.runs.find((r) => r.generation === gen);
    if (!run || !BYPASSABLE_SKIPS.has(run.status)) return 'Chỉ chạy tiếp được lần chạy bị bỏ qua vì bộ lọc.';
    const blocked = await this.noLiveWork(record, gen, openKnown, open, state);
    if (blocked !== null) return blocked;

    return this.tx(async (c) => {
      const moved = await c.query(
        `UPDATE localization_outbox
            SET state = 'pending', bypass_skips = true, next_attempt_at = now(),
                dispatch_attempts = 0, last_error = NULL
          WHERE aweme_id = $1 AND generation = $2 AND state = 'dispatched'`,
        [record.awemeId, gen],
      );
      if (moved.rowCount !== 1) throw new Skip(SKIP.changed);
      await this.log(c, record.awemeId, 'bypass_skip', { generation: gen, skipped: run.status });
    });
  }

  private async rerun(
    record: VideoRecord,
    gen: number,
    openKnown: boolean,
    open: OpenGeneration[],
    state: { temporalFailed: boolean },
  ): Promise<string | null> {
    const outbox = record.outbox;
    if (!outbox) return 'Video chưa vào hàng đợi localization.';
    if (outbox.state === 'rejected') return SKIP.rejected;
    if (outbox.state === 'held') return 'Video đang được giữ, hãy bấm Localize.';
    if (outbox.state === 'pending') return 'Video đã đang chờ chạy.';
    if (outbox.state !== 'dispatched' && outbox.state !== 'dead') return `Trạng thái ${outbox.state} không chạy lại được.`;
    const blocked = await this.noLiveWork(record, gen, openKnown, open, state);
    if (blocked !== null) return blocked;

    const readGeneration = outbox.generation;
    return this.tx(async (c) => {
      const moved = await c.query(
        `UPDATE localization_outbox
            SET generation = $2, state = 'pending', next_attempt_at = now(),
                dispatch_attempts = 0, last_error = NULL, workflow_id = NULL, bypass_skips = false
          WHERE aweme_id = $1 AND generation = $3 AND state IN ('dispatched', 'dead')`,
        [record.awemeId, gen + 1, readGeneration],
      );
      if (moved.rowCount !== 1) throw new Skip(SKIP.changed);
      await this.log(c, record.awemeId, 'rerun', { from_generation: gen, to_generation: gen + 1 });
    });
  }

  private log(c: PoolClient, awemeId: string, action: string, detail: Record<string, unknown>): Promise<unknown> {
    return c.query(`INSERT INTO dashboard_actions (aweme_id, action, detail) VALUES ($1, $2, $3::jsonb)`, [
      awemeId,
      action,
      JSON.stringify(detail),
    ]);
  }

  /** Locks the run row of this generation, which serializes approve, return and open_studio on one video. */
  private async lockRun(c: PoolClient, awemeId: string, gen: number) {
    // Lock first, then read the rest: a join under `FOR UPDATE` would hand a waiting
    // transaction the other tables as they were before the lock holder committed.
    const locked = await c.query(
      `SELECT status, project_key FROM localization.runs WHERE aweme_id = $1 AND generation = $2 FOR UPDATE`,
      [awemeId, gen],
    );
    if (locked.rows.length === 0) return undefined;
    const { rows } = await c.query(
      `SELECT $3::text AS status, $4::text AS project_key, s.revision, s.mismatch_count, s.dirty,
              d.decision, d.approved_revision,
              f.state AS render_state, f.approved_revision AS render_revision
         FROM (SELECT $1::text AS aweme_id, $2::int AS generation) k
         LEFT JOIN localization.review_status s ON s.aweme_id = k.aweme_id AND s.generation = k.generation
         LEFT JOIN review_decisions d ON d.aweme_id = k.aweme_id AND d.generation = k.generation
         LEFT JOIN localization.final_renders f ON f.aweme_id = k.aweme_id AND f.generation = k.generation`,
      [awemeId, gen, locked.rows[0].status, locked.rows[0].project_key],
    );
    return rows[0] as
      | {
          status: string;
          project_key: string | null;
          revision: string | null;
          mismatch_count: number | null;
          dirty: boolean | null;
          decision: string | null;
          approved_revision: string | null;
          render_state: string | null;
          render_revision: string | null;
        }
      | undefined;
  }

  private async approve(c: PoolClient, awemeId: string, gen: number, body: ActionBody): Promise<void> {
    const run = await this.lockRun(c, awemeId, gen);
    if (!run || !AWAITING.includes(run.status)) throw new Skip('Video không ở trạng thái chờ duyệt.');
    if (run.project_key === null) throw new Skip('Chưa có project review.');
    if (run.revision === null) throw new Skip('Chưa có bản review để duyệt.');
    if (run.dirty === true) throw new Skip('Review còn thay đổi chưa lưu.');
    if (run.revision !== body.revision) throw new Skip('Bản review đã đổi, hãy tải lại rồi duyệt.');
    if (await this.revoicing(run.project_key)) {
      throw new Skip('Studio đang tạo lại giọng cho video này. Chờ xong (khoảng 1–2 phút) rồi duyệt bản mới.');
    }
    const live = await this.liveRevision(run.project_key);
    if (live !== undefined && live !== body.revision) {
      throw new Skip('Bản review vừa đổi (vừa lưu hoặc tạo lại giọng). Chờ khoảng 1 phút để bản mới hiện lên rồi duyệt.');
    }
    if ((run.mismatch_count ?? 0) > 0 && body.confirm_mismatch !== true) {
      throw new Skip('Còn cue lệch, cần xác nhận mismatch.');
    }
    if (run.render_state === 'rendering') throw new Skip('Đang render bản cuối.');
    if (
      run.decision === 'approved' &&
      run.approved_revision === body.revision &&
      run.render_revision === body.revision
    ) {
      throw new Skip('Bản này đã được duyệt.');
    }

    await c.query(
      `INSERT INTO review_decisions (aweme_id, generation, decision, approved_revision, confirm_mismatch, note, decided_at)
       VALUES ($1, $2, 'approved', $3, $4, $5, now())
       ON CONFLICT (aweme_id, generation) DO UPDATE
         SET decision = 'approved', approved_revision = EXCLUDED.approved_revision,
             confirm_mismatch = EXCLUDED.confirm_mismatch, note = EXCLUDED.note, decided_at = now()`,
      [awemeId, gen, body.revision, body.confirm_mismatch === true, body.note ?? null],
    );
    // The render worker takes queued videos from the lowest episode up.
    const episode = (await episodeOfVideo(c, awemeId))?.episode?.number ?? null;
    const queued = await c.query(
      `INSERT INTO localization.final_renders (aweme_id, generation, approved_revision, state, attempts, error, episode)
       VALUES ($1, $2, $3, 'queued', 0, NULL, $4)
       ON CONFLICT (aweme_id, generation) DO UPDATE
         SET approved_revision = EXCLUDED.approved_revision, state = 'queued', attempts = 0, error = NULL,
             claim = NULL, lease_expires_at = NULL, episode = EXCLUDED.episode
       WHERE localization.final_renders.state <> 'rendering'`,
      [awemeId, gen, body.revision, episode],
    );
    // The render worker does not take the run lock; if it claimed the row since it was read,
    // roll the decision back too instead of leaving it on a revision the render is not using.
    if (queued.rowCount !== 1) throw new Skip('Đang render bản cuối.');
    await this.log(c, awemeId, 'approve', {
      generation: gen,
      revision: body.revision,
      confirm_mismatch: body.confirm_mismatch === true,
    });
  }

  private async returnToEditor(c: PoolClient, awemeId: string, gen: number, body: ActionBody): Promise<void> {
    const run = await this.lockRun(c, awemeId, gen);
    if (!run || !AWAITING.includes(run.status)) throw new Skip('Video không ở trạng thái chờ duyệt hoặc đã render.');
    if (run.decision === 'returned') throw new Skip('Đã trả lại rồi.');
    const published = await c.query(
      `SELECT 1 FROM publications WHERE aweme_id = $1 AND generation = $2 AND state = 'published'`,
      [awemeId, gen],
    );
    if (published.rows.length > 0) throw new Skip('Video đã đăng, hãy bỏ đánh dấu đã đăng trước.');
    if (run.render_state === 'rendering') throw new Skip('Đang render bản cuối.');

    await c.query(
      `INSERT INTO review_decisions (aweme_id, generation, decision, approved_revision, confirm_mismatch, note, decided_at)
       VALUES ($1, $2, 'returned', NULL, false, $3, now())
       ON CONFLICT (aweme_id, generation) DO UPDATE
         SET decision = 'returned', approved_revision = NULL, confirm_mismatch = false,
             note = EXCLUDED.note, decided_at = now()`,
      [awemeId, gen, body.note ?? null],
    );
    await c.query(
      `DELETE FROM localization.final_renders WHERE aweme_id = $1 AND generation = $2 AND state <> 'rendering'`,
      [awemeId, gen],
    );
    await this.log(c, awemeId, 'return', { generation: gen, note: body.note ?? null });
  }

  private async rerender(c: PoolClient, awemeId: string, gen: number): Promise<void> {
    const { rows } = await c.query(
      `SELECT r.project_key, f.approved_revision FROM localization.final_renders f
         JOIN localization.runs r ON r.aweme_id = f.aweme_id AND r.generation = f.generation
        WHERE f.aweme_id = $1 AND f.generation = $2`,
      [awemeId, gen],
    );
    if (rows.length === 1) {
      const live = await this.liveRevision(rows[0].project_key);
      // A render of a revision that is no longer HEAD is refused every time: approve the new one.
      if (live !== undefined && live !== rows[0].approved_revision) {
        throw new Skip('Bản đã duyệt không còn là bản hiện tại (đã sửa sau khi duyệt). Bấm Duyệt để duyệt bản mới.');
      }
    }
    const moved = await c.query(
      `UPDATE localization.final_renders f
          SET state = 'queued', attempts = 0, error = NULL, claim = NULL, lease_expires_at = NULL
        WHERE f.aweme_id = $1 AND f.generation = $2 AND f.state IN ('failed', 'rendered')
          AND EXISTS (SELECT 1 FROM review_decisions d
                       WHERE d.aweme_id = f.aweme_id AND d.generation = f.generation
                         AND d.decision = 'approved' AND d.approved_revision = f.approved_revision)`,
      [awemeId, gen],
    );
    if (moved.rowCount !== 1) throw new Skip('Chỉ render lại được bản đã duyệt đang lỗi hoặc đã render.');
    await this.log(c, awemeId, 'rerender', { generation: gen });
  }

  private async publication(c: PoolClient, awemeId: string, gen: number, body: ActionBody): Promise<void> {
    const rendered = `(EXISTS (SELECT 1 FROM localization.final_renders f
                                WHERE f.aweme_id = $1 AND f.generation = $2 AND f.state = 'rendered')
                      OR EXISTS (SELECT 1 FROM localization.runs r
                                  WHERE r.aweme_id = $1 AND r.generation = $2 AND r.output_key IS NOT NULL))`;
    if (body.action === 'mark_published') {
      const moved = await c.query(
        `INSERT INTO publications (aweme_id, generation, state, platform, post_url, note, updated_at)
         SELECT $1, $2, 'published', $3, $4, $5, now() WHERE ${rendered}
         ON CONFLICT (aweme_id, generation) DO UPDATE
           SET state = 'published',
               platform = COALESCE(EXCLUDED.platform, publications.platform),
               post_url = COALESCE(EXCLUDED.post_url, publications.post_url),
               note = COALESCE(EXCLUDED.note, publications.note), updated_at = now()
           WHERE publications.state <> 'published'`,
        [awemeId, gen, body.platform ?? null, body.post_url ?? null, body.note ?? null],
      );
      if (moved.rowCount !== 1) throw new Skip('Video chưa render xong hoặc đã được đánh dấu đã đăng.');
      await this.log(c, awemeId, 'mark_published', { generation: gen, platform: body.platform ?? null });
      return;
    }
    const moved = await c.query(
      `UPDATE publications SET state = 'unpublished', note = COALESCE($3, note), updated_at = now()
        WHERE aweme_id = $1 AND generation = $2 AND state <> 'unpublished' AND ${rendered}`,
      [awemeId, gen, body.note ?? null],
    );
    if (moved.rowCount !== 1) throw new Skip('Video chưa được đánh dấu đã đăng.');
    await this.log(c, awemeId, 'mark_unpublished', { generation: gen });
  }

  private async openStudio(c: PoolClient, awemeId: string, gen: number): Promise<void> {
    const run = await this.lockRun(c, awemeId, gen);
    if (!run || run.project_key === null) throw new Skip('Chưa có project review để mở Studio.');
    const inserted = await c.query(
      `INSERT INTO studio_open_requests (aweme_id, generation)
       SELECT $1, $2
        WHERE NOT EXISTS (SELECT 1 FROM studio_open_requests
                           WHERE aweme_id = $1 AND generation = $2 AND state = 'pending')`,
      [awemeId, gen],
    );
    if (inserted.rowCount !== 1) throw new Skip('Đã có yêu cầu mở Studio đang chờ.');
    await this.log(c, awemeId, 'open_studio', { generation: gen });
  }

  /**
   * Queues a request for the Mac worker to save this generation's final (and SRT) into the
   * video's collection folder. Folder, file name and storage keys are captured now, so a later
   * rename or move does not redirect it. Keys are resolved exactly as the media links resolve
   * them, so only a file in this generation's review folder, or its legacy output, can be named.
   * The partial unique index on open requests makes a second click (even a concurrent one) a
   * no-op rather than a second export.
   */
  private async saveToFolder(c: PoolClient, awemeId: string, gen: number): Promise<void> {
    const placed = await c.query<{ collection_id: string; kind: string; name: string; save_subdir: string | null; mix_episode: number | null }>(
      `SELECT c.id AS collection_id, c.kind, c.name, c.save_subdir, v.mix_episode
         FROM videos v JOIN collections c ON c.id = v.collection_id
        WHERE v.aweme_id = $1
          FOR SHARE OF v FOR KEY SHARE OF c`,
      [awemeId],
    );
    const video = placed.rows[0];
    if (!video) throw new Skip(SKIP.notFound);
    if (video.save_subdir === null) {
      throw new Skip(`Collection «${video.name}» chưa có thư mục lưu; hãy đặt thư mục cho collection trước.`);
    }
    const final = await resolveRenderKey(c, awemeId, gen, 'final');
    if (!final) throw new Skip(`Generation ${gen} chưa có bản cuối đã render.`);
    // A legacy final has no SRT; an SRT is only taken beside a final from the review folder.
    const srt = final.key.startsWith('output/review/') ? await resolveRenderKey(c, awemeId, gen, 'srt') : null;
    const fileStem = fileStemOf(awemeId, (await episodeOfVideo(c, awemeId))?.episode ?? null);
    const inserted = await c.query(
      `INSERT INTO folder_exports (aweme_id, generation, collection_id, target_subdir, file_stem, final_key, srt_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (aweme_id, generation) WHERE state IN ('pending', 'exporting') DO NOTHING`,
      [awemeId, gen, video.collection_id, video.save_subdir, fileStem, final.key, srt?.key ?? null],
    );
    if (inserted.rowCount !== 1) throw new Skip('Đã có yêu cầu lưu thư mục đang chờ hoặc đang lưu.');
    await this.log(c, awemeId, 'save_to_folder', {
      generation: gen,
      collection_id: video.collection_id,
      target_subdir: video.save_subdir,
      file_stem: fileStem,
    });
  }
}
