import type { NotificationItem } from '../api/types';
import { Icon } from '../components/Icon';
import { formatDateTime, relativeTime } from '../dashboard/format';

/** One notification; the whole row is a button. Shared by the dashboard card and the page. */
export function NotificationRow({ item, onOpen }: { item: NotificationItem; onOpen: (item: NotificationItem) => void }) {
  const unread = !item.read_at;
  return (
    <li>
      <button
        type="button"
        data-testid="notification-row"
        data-id={item.id}
        data-unread={String(unread)}
        onClick={() => onOpen(item)}
        className="flex min-h-11 w-full items-start gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors hover:bg-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
      >
        <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${unread ? 'bg-primary' : 'bg-transparent'}`} />
        {unread ? <span className="sr-only">Chưa đọc: </span> : null}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className={`break-words ${unread ? 'font-semibold text-text-primary' : 'text-text-secondary'}`}>{item.title}</span>
            {item.resolved_at ? (
              <span className="rounded bg-status-success-bg px-1 text-[10px] text-status-success-text">đã xử lý</span>
            ) : null}
          </span>
          {item.body ? <span className="block truncate text-xs text-text-secondary">{item.body}</span> : null}
        </span>
        <time dateTime={item.created_at} title={formatDateTime(item.created_at)} className="shrink-0 font-mono text-[11px] text-text-muted">
          {relativeTime(item.created_at)} trước
        </time>
        {item.target.type === 'external' ? (
          <span className="shrink-0 text-text-muted" title="Mở ở tab mới">
            <Icon name="external" size={14} />
            <span className="sr-only"> (mở ở tab mới)</span>
          </span>
        ) : null}
      </button>
    </li>
  );
}
