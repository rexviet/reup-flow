import { NotificationsBody } from './NotificationsCard';
import { useNotifications } from './useNotifications';

export const PAGE_LIMIT = 50;

/** `#/notifications`: every notification, newest first, 50 more per click. */
export function NotificationsPage() {
  const state = useNotifications(PAGE_LIMIT);
  return (
    <section aria-labelledby="notifications-title" className="card flex flex-col gap-3">
      <NotificationsBody state={state} heading="h1" headingClass="text-xl font-bold tracking-tight text-text-primary" />
      {state.loadMoreError ? (
        <p role="alert" className="text-xs text-status-error-text">
          Không tải thêm được: {state.loadMoreError}
        </p>
      ) : null}
      {state.hasMore ? (
        <button type="button" className="btn btn-neutral self-center" disabled={state.loadingMore} onClick={state.loadMore}>
          Tải thêm
        </button>
      ) : null}
    </section>
  );
}
