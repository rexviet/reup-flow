import type { ElementType, ReactNode } from 'react';
import { ActionNotice } from '../dashboard/ActionNotice';
import { NotificationRow } from './NotificationRow';
import { useNotifications, type NotificationsState } from './useNotifications';

export const CARD_LIMIT = 10;

/** Title, the server's unread count and mark-all; the rows (or the empty/error line) below. */
export function NotificationsBody({
  state,
  heading: Heading,
  headingClass,
  extra,
}: {
  state: NotificationsState;
  heading: ElementType;
  headingClass: string;
  extra?: ReactNode;
}) {
  const { items, unreadCount, loading, loadError } = state;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Heading id="notifications-title" className={headingClass}>
          Thông báo
        </Heading>
        {unreadCount !== null ? (
          <span
            data-testid="unread-count"
            className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold ${
              unreadCount > 0 ? 'bg-status-error-bg text-status-error-text' : 'bg-status-success-bg text-status-success-text'
            }`}
          >
            {unreadCount} chưa đọc
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          {unreadCount ? (
            <button type="button" className="btn btn-ghost" disabled={state.markingAll} onClick={state.markAll}>
              Đánh dấu tất cả đã đọc
            </button>
          ) : null}
          {extra}
        </div>
      </div>
      <ActionNotice runner={{ result: null, error: state.actionError, clear: state.clearActionError }} />
      {loadError ? (
        <p role="alert" className="text-xs text-status-error-text">
          Không tải được thông báo: {loadError}
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul aria-labelledby="notifications-title" className="flex flex-col gap-0.5">
          {items.map((n) => (
            <NotificationRow key={n.id} item={n} onOpen={state.open} />
          ))}
        </ul>
      ) : !loading && !loadError ? (
        <p className="text-sm text-text-secondary">Chưa có thông báo</p>
      ) : null}
    </>
  );
}

/** The dashboard card: the newest notifications, and a link to the full list. */
export function NotificationsCard() {
  const state = useNotifications(CARD_LIMIT);
  return (
    <section aria-labelledby="notifications-title" className="card flex flex-col gap-2">
      <NotificationsBody
        state={state}
        heading="h2"
        headingClass="card-title"
        extra={
          <a href="#/notifications" className="btn btn-neutral">
            Xem thêm
          </a>
        }
      />
    </section>
  );
}
