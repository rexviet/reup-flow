import { Injectable, NotFoundException } from '@nestjs/common';
import type { Notification } from '../db/schema';
import { isHostOrSubdomainOf } from '../jobs/jobs.schemas';
import type { INotifiable, NotificationDraft, NotificationTarget } from './notifiable';
import { NotificationsRepository, type ListCursor } from './notifications.repository';
import { encodeCursor } from './notifications.schemas';

/** The web opens an `external` target in a new tab: https on douyin.com (or a subdomain) only. */
const EXTERNAL_TARGET_HOSTS = ['douyin.com'] as const;

export interface NotificationItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  target: { type: string; ref: string };
  created_at: string;
  read_at: string | null;
  resolved_at: string | null;
}

export interface NotificationPage {
  items: NotificationItem[];
  unread_count: number;
  next_cursor: string | null;
  /** Server clock at read time; the web sends it back as read-all's `as_of`. */
  as_of: string;
}

function isAllowedExternalUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && isHostOrSubdomainOf(url.hostname, EXTERNAL_TARGET_HOSTS);
}

/** Throws for a draft that must never reach the table; the caller's flow has a bug. */
function assertValidDraft(draft: NotificationDraft): void {
  if (!draft.dedupeKey.trim()) throw new Error('notification dedupeKey is empty');
  if (!draft.title.trim()) throw new Error('notification title is empty');
  const target: NotificationTarget = draft.target;
  switch (target.type) {
    case 'video':
      if (!target.awemeId.trim()) throw new Error('notification video target has no awemeId');
      return;
    case 'channel':
      if (!target.secUserId.trim()) throw new Error('notification channel target has no secUserId');
      return;
    case 'external':
      if (!isAllowedExternalUrl(target.url)) {
        throw new Error(`notification external target must be an https douyin.com URL: ${target.url}`);
      }
      return;
    default:
      throw new Error(`unknown notification target type: ${(target as { type: unknown }).type}`);
  }
}

function toItem(n: Notification): NotificationItem {
  return {
    id: n.id,
    kind: n.kind,
    title: n.title,
    body: n.body,
    target: { type: n.targetType, ref: n.targetRef },
    created_at: n.createdAt.toISOString(),
    read_at: n.readAt?.toISOString() ?? null,
    resolved_at: n.resolvedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class NotificationsService implements INotifiable {
  constructor(private readonly repo: NotificationsRepository) {}

  async createNotification(draft: NotificationDraft): Promise<Notification | null> {
    assertValidDraft(draft);
    return this.repo.insert(draft);
  }

  /**
   * Items, unread count and `as_of` come from one snapshot. Read separately, a row committed
   * between the reads could be counted and fall under `as_of` without being in the items,
   * and read-all with that `as_of` would mark a row the user never saw.
   */
  async list(opts: { limit: number; before?: ListCursor }): Promise<NotificationPage> {
    // The summary goes first: its statement starts the snapshot (see unreadSummary).
    const { unread, items, hasMore } = await this.repo.readSnapshot(async (repo) => {
      const summary = await repo.unreadSummary();
      return { unread: summary, ...(await repo.list(opts)) };
    });
    const last = items[items.length - 1];
    return {
      items: items.map(toItem),
      unread_count: unread.count,
      next_cursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
      as_of: unread.asOf.toISOString(),
    };
  }

  async markRead(id: string): Promise<{ id: string; read_at: string }> {
    const row = await this.repo.markRead(id);
    if (!row) throw new NotFoundException(`notification ${id} not found`);
    return { id: row.id, read_at: row.readAt.toISOString() };
  }

  async markAllRead(asOf: Date): Promise<{ updated: number }> {
    return { updated: await this.repo.markAllRead(asOf) };
  }

  openAttentionKeys(): Promise<string[]> {
    return this.repo.openAttentionKeys();
  }

  resolve(keys: readonly string[]): Promise<number> {
    return this.repo.resolve(keys);
  }
}
