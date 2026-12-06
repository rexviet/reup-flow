import type { NotificationItem } from '../api/types';

/** The server only stores https douyin.com URLs; anything else is not opened (no `javascript:`). */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The in-app page a target opens, or null when it opens elsewhere (or nowhere). */
export function targetHash(target: NotificationItem['target']): string | null {
  switch (target.type) {
    case 'video':
      return `#/video/${target.ref}`;
    case 'channel':
      return `#/?channel=${encodeURIComponent(target.ref)}`;
    default:
      return null;
  }
}

/**
 * Runs inside the click handler. `markRead` updates the UI at once, calls the API and resolves
 * to whether the read was stored.
 * - external: the tab opens first, synchronously: a popup opened after an `await` is no longer
 *   tied to the click and the browser blocks it. A non-https URL opens nothing and stays unread.
 * - video/channel: an unread one navigates once its read is stored. Leaving the page earlier would
 *   unmount the list and hide a failed read; after a failure the row stays, with the error.
 */
export function openNotification(item: NotificationItem, markRead: (id: string) => Promise<boolean>): void {
  const { type, ref } = item.target;
  const unread = !item.read_at;
  if (type === 'external') {
    if (!isHttpsUrl(ref)) return;
    window.open(ref, '_blank', 'noopener,noreferrer');
    if (unread) void markRead(item.id);
    return;
  }
  const hash = targetHash(item.target);
  if (!unread) {
    if (hash) window.location.hash = hash;
    return;
  }
  void markRead(item.id).then((stored) => {
    if (stored && hash) window.location.hash = hash;
  });
}
