import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getNotifications, markAllNotificationsRead, markNotificationRead } from '../api/client';
import type { NotificationItem } from '../api/types';
import { LIST_POLL_MS } from '../dashboard/useDashboard';
import { usePolling } from '../hooks/usePolling';
import { openNotification } from './open-notification';

export interface NotificationsState {
  /** Newest first, what the list shows (optimistic reads applied). */
  items: NotificationItem[];
  /** From the server's count, minus reads still on their way; null before the first answer. */
  unreadCount: number | null;
  loading: boolean;
  loadError: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: string | null;
  loadMore: () => void;
  /** Marks the notification read when unread and opens its target. */
  open: (item: NotificationItem) => void;
  markingAll: boolean;
  markAll: () => void;
  actionError: string | null;
  clearActionError: () => void;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The server's order: `created_at` then id, both descending (ids are lowercase uuids). */
function compareDesc(a: NotificationItem, b: NotificationItem): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function withItems(into: Map<string, NotificationItem>, items: readonly NotificationItem[]): Map<string, NotificationItem> {
  const next = new Map(into);
  for (const i of items) next.set(i.id, i);
  return next;
}

/**
 * The first `pageSize` notifications on the dashboard's poll (paused while the tab is hidden),
 * plus older pages loaded by cursor. Once an older page is loaded, every poll of the first page
 * is merged into what is kept: a notification pushed off the first page by a newer one stays,
 * so the list has neither a gap nor a duplicate between the first page and the older ones.
 */
export function useNotifications(pageSize: number): NotificationsState {
  const fetcher = useCallback(() => getNotifications({ limit: pageSize }), [pageSize]);
  const head = usePolling(fetcher, LIST_POLL_MS, { pauseWhenHidden: true });
  const refreshHead = head.refresh;

  const [older, setOlder] = useState<{ items: Map<string, NotificationItem>; cursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  // Reads sent and not failed: shown read at once. The value is the stored read_at once the API
  // answered (database clock), null while the call is on its way.
  const [reading, setReading] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [markingAll, setMarkingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Bumped when the kept pages are dropped, so a page still on its way is not added back.
  const generation = useRef(0);

  useEffect(() => {
    const page = head.data;
    if (!page) return;
    setOlder((prev) => {
      if (!prev) return prev;
      const last = page.items[page.items.length - 1];
      // More arrived between two polls than one page holds (a hidden tab, failed polls, a burst):
      // the first page no longer reaches the kept ones. Start again from the first page and its
      // cursor rather than keep a gap "Tải thêm" could never fill.
      if (page.next_cursor !== null && last && !prev.items.has(last.id)) {
        generation.current += 1;
        return null;
      }
      return { ...prev, items: withItems(prev.items, page.items) };
    });
  }, [head.data]);

  const serverItems = useMemo(() => {
    const first = head.data?.items ?? [];
    if (!older) return first;
    return [...withItems(older.items, first).values()].sort(compareDesc);
  }, [head.data, older]);

  const items = useMemo(
    () => serverItems.map((i) => (!i.read_at && reading.has(i.id) ? { ...i, read_at: reading.get(i.id) ?? new Date().toISOString() } : i)),
    [serverItems, reading],
  );

  // A read counts against the server's number until that number includes it: while the call is
  // on its way, or when it was stored at or after the `as_of` of the count (the same millisecond
  // cannot tell which came first; the next poll settles it). Older pages are not polled, so the
  // item's own read_at cannot tell.
  const unreadCount = useMemo(() => {
    if (!head.data) return null;
    const asOf = Date.parse(head.data.as_of);
    let pending = 0;
    for (const readAt of reading.values()) if (readAt === null || Date.parse(readAt) >= asOf) pending += 1;
    return Math.max(0, head.data.unread_count - pending);
  }, [head.data, reading]);

  const cursor = older ? older.cursor : (head.data?.next_cursor ?? null);

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return;
    const base = head.data?.items ?? [];
    const mine = generation.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    getNotifications({ limit: pageSize, before: cursor })
      .then((page) => {
        if (mine !== generation.current) return;
        setOlder((prev) => ({
          items: withItems(prev?.items ?? withItems(new Map(), base), page.items),
          cursor: page.next_cursor,
        }));
      })
      .catch((err: unknown) => setLoadMoreError(messageOf(err)))
      .finally(() => setLoadingMore(false));
  }, [cursor, loadingMore, head.data, pageSize]);

  const markRead = useCallback((id: string): Promise<boolean> => {
    setActionError(null);
    setReading((prev) => new Map(prev).set(id, null));
    return markNotificationRead(id).then(
      (res) => {
        setReading((prev) => new Map(prev).set(id, res.read_at));
        return true;
      },
      (err: unknown) => {
        setReading((prev) => {
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        setActionError(`Không đánh dấu đã đọc được: ${messageOf(err)}`);
        return false;
      },
    );
  }, []);

  const open = useCallback(
    (item: NotificationItem) => {
      // A second click while the first read is on its way does not send another.
      openNotification(item, (id) => (reading.has(id) ? Promise.resolve(false) : markRead(id)));
    },
    [markRead, reading],
  );

  const asOf = head.data?.as_of;
  const markAll = useCallback(() => {
    if (!asOf || markingAll) return;
    setMarkingAll(true);
    setActionError(null);
    // The server clock of the list on screen: a notification created after it stays unread.
    markAllNotificationsRead(asOf)
      .then(() => {
        generation.current += 1;
        setOlder(null);
        refreshHead();
      })
      .catch((err: unknown) => setActionError(`Không đánh dấu tất cả đã đọc được: ${messageOf(err)}`))
      .finally(() => setMarkingAll(false));
  }, [asOf, markingAll, refreshHead]);

  const clearActionError = useCallback(() => setActionError(null), []);

  return {
    items,
    unreadCount,
    loading: head.loading,
    loadError: head.error ? head.error.message : null,
    hasMore: cursor !== null,
    loadingMore,
    loadMoreError,
    loadMore,
    open,
    markingAll,
    markAll,
    actionError,
    clearActionError,
  };
}
