import type { Pool, PoolClient } from 'pg';
import type { Notification } from '../db/schema';
import type { NotificationDraft, NotificationTarget } from './notifiable';

/** A pool or a checked-out client: the repository runs single statements only. */
export type Queryable = Pick<Pool, 'query'>;

/**
 * The pool, or `{ query }` alone (a checked-out client's): `readSnapshot` needs `connect`
 * to check a client out; every other method runs one statement on `query`.
 */
export type Db = Queryable & { connect?: () => Promise<PoolClient> };

export interface ListCursor {
  createdAt: Date;
  id: string;
}

interface NotificationRow {
  id: string;
  kind: string;
  dedupe_key: string;
  title: string;
  body: string;
  target_type: string;
  target_ref: string;
  created_at: Date;
  read_at: Date | null;
  resolved_at: Date | null;
}

const COLUMNS = 'id, kind, dedupe_key, title, body, target_type, target_ref, created_at, read_at, resolved_at';

function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    title: row.title,
    body: row.body,
    targetType: row.target_type,
    targetRef: row.target_ref,
    createdAt: row.created_at,
    readAt: row.read_at,
    resolvedAt: row.resolved_at,
  };
}

function targetRef(target: NotificationTarget): string {
  switch (target.type) {
    case 'video':
      return target.awemeId;
    case 'channel':
      return target.secUserId;
    case 'external':
      return target.url;
  }
}

/**
 * Plain SQL on the `notifications` table (migrations/261206-notifications.sql). The list
 * pages by the `(created_at, id)` keyset; `created_at` holds milliseconds, so a cursor
 * built from a JS `Date` matches the stored value exactly.
 */
export class NotificationsRepository {
  constructor(private readonly db: Db) {}

  /**
   * Runs `fn` on one REPEATABLE READ, READ ONLY transaction: every read in it sees the
   * same snapshot, so a row committed between two of them is in none.
   */
  async readSnapshot<T>(fn: (repo: NotificationsRepository) => Promise<T>): Promise<T> {
    if (!this.db.connect) throw new Error('readSnapshot needs a pool, not a checked-out client');
    const client = await this.db.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await fn(new NotificationsRepository({ query: client.query.bind(client) }));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((rollbackErr: unknown) => {
        // A client that cannot roll back may still be inside the transaction: drop it.
        broken = rollbackErr instanceof Error ? rollbackErr : new Error('rollback failed');
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /** Null when a row with this dedupe_key exists already (or a concurrent insert won). */
  async insert(draft: NotificationDraft): Promise<Notification | null> {
    const { rows } = await this.db.query<NotificationRow>(
      `INSERT INTO notifications (kind, dedupe_key, title, body, target_type, target_ref)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [draft.kind, draft.dedupeKey, draft.title, draft.body, draft.target.type, targetRef(draft.target)],
    );
    return rows[0] ? toNotification(rows[0]) : null;
  }

  /** Newest first, strictly older than `before`; reads one extra row to know if more exist. */
  async list(opts: { limit: number; before?: ListCursor }): Promise<{ items: Notification[]; hasMore: boolean }> {
    const params: unknown[] = [opts.limit + 1];
    let where = '';
    if (opts.before) {
      params.push(opts.before.createdAt, opts.before.id);
      where = 'WHERE (created_at, id) < ($2, $3)';
    }
    const { rows } = await this.db.query<NotificationRow>(
      `SELECT ${COLUMNS} FROM notifications ${where} ORDER BY created_at DESC, id DESC LIMIT $1`,
      params,
    );
    return { items: rows.slice(0, opts.limit).map(toNotification), hasMore: rows.length > opts.limit };
  }

  /**
   * Unread count and the database clock when it was read: the web sends `asOf` back to
   * read-all, so "mark all read" uses the server clock, not the browser's.
   *
   * `statement_timestamp()`, not `now()`: inside `readSnapshot` this is the first read, and
   * its snapshot is taken as this statement starts, while `now()` would be the earlier
   * BEGIN, before which a visible row could have been created.
   */
  async unreadSummary(): Promise<{ count: number; asOf: Date }> {
    const { rows } = await this.db.query<{ n: number; as_of: Date }>(
      // Rounded like created_at (timestamptz(3)); a raw timestamp would reach JS truncated
      // and could fall below a row inserted in the same millisecond.
      'SELECT count(*)::int AS n, statement_timestamp()::timestamptz(3) AS as_of FROM notifications WHERE read_at IS NULL',
    );
    return { count: rows[0].n, asOf: rows[0].as_of };
  }

  /**
   * Marks the row read if it is not yet; either way returns its id and read_at, or null
   * when no row has this id. Always an UPDATE that keeps an earlier read_at: a call that
   * waited on a concurrent one re-reads the committed row, where a separate SELECT would
   * still see the old snapshot with read_at NULL.
   */
  async markRead(id: string): Promise<{ id: string; readAt: Date } | null> {
    const { rows } = await this.db.query<{ id: string; read_at: Date }>(
      'UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 RETURNING id, read_at',
      [id],
    );
    return rows[0] ? { id: rows[0].id, readAt: rows[0].read_at } : null;
  }

  /**
   * Marks read every unread row created at or before `asOf`, the moment the user saw the
   * list. `asOf` is capped at now() so a client clock ahead cannot reach later rows.
   */
  async markAllRead(asOf: Date): Promise<number> {
    const result = await this.db.query(
      `UPDATE notifications SET read_at = now()
        WHERE read_at IS NULL AND created_at <= LEAST($1::timestamptz, now()::timestamptz(3))`,
      [asOf],
    );
    return result.rowCount ?? 0;
  }

  /** Dedupe keys of attention notifications whose cause has not cleared yet. */
  async openAttentionKeys(): Promise<string[]> {
    const { rows } = await this.db.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM notifications WHERE kind = 'attention' AND resolved_at IS NULL ORDER BY dedupe_key`,
    );
    return rows.map((r) => r.dedupe_key);
  }

  /** The cause went away: resolve these and mark them read, keeping an earlier read_at. */
  async resolve(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const result = await this.db.query(
      `UPDATE notifications SET resolved_at = now(), read_at = coalesce(read_at, now())
        WHERE dedupe_key = ANY($1::text[]) AND resolved_at IS NULL`,
      [keys],
    );
    return result.rowCount ?? 0;
  }
}
