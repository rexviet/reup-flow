import type { ChannelItem, NotificationItem } from '../api/types';

/**
 * An in-memory stand-in for the downloader routes the notifications UI and the channel panel
 * call, behind a fake `fetch`. It follows notifications.schemas.ts / notifications.repository.ts
 * (keyset `(created_at, id)` paging with an opaque cursor, read-all capped at `as_of` and the
 * server clock, strict bodies) and profiles.controller.ts, so the tests drive the real client.
 * A queued failure answers like Nest (`{ statusCode, message }`) or rejects like a dead network.
 */

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export type Failure = { status: number; message?: string } | 'network';

const DATETIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Newest first, ties broken by id descending, as the repository orders. */
function compareDesc(a: NotificationItem, b: NotificationItem): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function encodeCursor(n: NotificationItem): string {
  return window.btoa(`${n.created_at}|${n.id}`);
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  let text: string;
  try {
    text = window.atob(cursor);
  } catch {
    throw new HttpError(400, 'before: before is not a valid cursor');
  }
  const [createdAt, id, ...rest] = text.split('|');
  if (!createdAt || !id || rest.length > 0) throw new HttpError(400, 'before: before is not a valid cursor');
  return { createdAt, id };
}

let seq = 0;

/** A notification the server would return; ids sort like Postgres uuids (lowercase hex). */
export function notification(over: Partial<NotificationItem> = {}): NotificationItem {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    kind: 'attention',
    title: `Thông báo ${seq}`,
    body: 'Kênh A: Chạy lại video.',
    target: { type: 'video', ref: '7001' },
    created_at: '2026-12-06T02:00:00.000Z',
    read_at: null,
    resolved_at: null,
    ...over,
  };
}

export class FakeNotificationsServer {
  calls: Call[] = [];
  notifications: NotificationItem[] = [];
  channels: ChannelItem[] = [];
  retried: string[] = [];
  /** The database clock: `as_of` of every list and the cap of read-all. */
  now = '2026-12-06T03:00:00.000Z';
  private failures: Array<{ method: string; path: RegExp; failure: Failure }> = [];

  /** The next request matching `method` and `path` fails once. */
  failNext(method: string, path: RegExp, failure: Failure): void {
    this.failures.push({ method, path, failure });
  }

  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((c) => c.method === method && path.test(c.path));
  }

  fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    this.calls.push({ method, path: url.pathname, query: url.searchParams, body });

    const i = this.failures.findIndex((f) => f.method === method && f.path.test(url.pathname));
    if (i >= 0) {
      const [{ failure }] = this.failures.splice(i, 1);
      if (failure === 'network') throw new TypeError('Failed to fetch');
      return json(failure.status, { statusCode: failure.status, message: failure.message ?? 'Internal server error' });
    }

    try {
      return json(200, this.route(method, url.pathname, url.searchParams, body));
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { statusCode: err.status, message: err.message });
      throw err;
    }
  };

  private route(method: string, path: string, query: URLSearchParams, body: unknown): unknown {
    if (method === 'GET' && path === '/api/notifications') return this.list(query);
    if (method === 'POST' && path === '/api/notifications/read-all') return this.readAll(body);
    const read = /^\/api\/notifications\/([^/]+)\/read$/.exec(path);
    if (method === 'POST' && read) return this.read(read[1]);
    if (method === 'GET' && path === '/api/dashboard/channels') return { items: this.channels, sources: { postgres: 'ok', temporal: 'ok' } };
    const profile = /^\/api\/profiles\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && profile) return this.patchProfile(decodeURIComponent(profile[1]), body);
    const retry = /^\/api\/jobs\/([^/]+)\/retry$/.exec(path);
    if (method === 'POST' && retry) return this.retry(retry[1]);
    throw new HttpError(404, `Cannot ${method} ${path}`);
  }

  private list(query: URLSearchParams) {
    const limit = query.has('limit') ? Number(query.get('limit')) : 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'limit: must be 1..100');
    const before = query.get('before');
    const cursor = before === null ? null : decodeCursor(before);
    const sorted = [...this.notifications].sort(compareDesc);
    const older = cursor
      ? sorted.filter((n) => n.created_at < cursor.createdAt || (n.created_at === cursor.createdAt && n.id < cursor.id))
      : sorted;
    const items = older.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map((n) => ({ ...n, target: { ...n.target } })),
      unread_count: this.notifications.filter((n) => n.read_at === null).length,
      next_cursor: older.length > limit && last ? encodeCursor(last) : null,
      as_of: this.now,
    };
  }

  private readAll(body: unknown) {
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    const asOf = (body as { as_of?: unknown } | undefined)?.as_of;
    if (keys.length !== 1 || typeof asOf !== 'string' || !DATETIME_WITH_OFFSET.test(asOf)) {
      throw new HttpError(400, 'as_of: Invalid datetime');
    }
    const cap = Math.min(Date.parse(asOf), Date.parse(this.now));
    let updated = 0;
    for (const n of this.notifications) {
      if (n.read_at === null && Date.parse(n.created_at) <= cap) {
        n.read_at = this.now;
        updated += 1;
      }
    }
    return { updated };
  }

  private read(id: string) {
    const n = this.notifications.find((x) => x.id === id);
    if (!n) throw new HttpError(404, `notification ${id} not found`);
    n.read_at ??= this.now;
    return { id: n.id, read_at: n.read_at };
  }

  private patchProfile(secUserId: string, body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    const keys = Object.keys(b);
    const allowed = ['auto_localize', 'followed'];
    if (keys.length === 0 || keys.some((k) => !allowed.includes(k) || typeof b[k] !== 'boolean')) {
      throw new HttpError(400, 'body: auto_localize or followed is required');
    }
    const channel = this.channels.find((c) => c.sec_user_id === secUserId);
    if (!channel) throw new HttpError(404, `profile ${secUserId} not found`);
    if (typeof b.auto_localize === 'boolean') channel.auto_localize = b.auto_localize;
    if (typeof b.followed === 'boolean') channel.followed = b.followed;
    return { sec_user_id: channel.sec_user_id, auto_localize: channel.auto_localize, followed: channel.followed };
  }

  private retry(jobId: string) {
    const channel = this.channels.find((c) => c.latest_job?.id === jobId);
    if (!channel?.latest_job) throw new HttpError(404, `job ${jobId} not found`);
    this.retried.push(jobId);
    return { job: { job_id: jobId, status: 'pending' }, videos_reset: 0 };
  }
}
