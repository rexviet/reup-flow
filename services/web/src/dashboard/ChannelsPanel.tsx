import { useEffect, useRef, useState } from 'react';
import { cancelJob, createJob, createVideo, retryJob, setAutoLocalize, setFollowed } from '../api/client';
import type { ChannelListResponse, CollectionItem, CookieStatus, JobListResponse } from '../api/types';
import { CookieBadge } from '../components/CookieBadge';
import { JobCard } from '../components/JobCard';
import { isVideoUrl, JobForm, type JobFormOptions } from '../components/JobForm';
import { formatDateTime } from './format';

export interface ChannelsPanelProps {
  cookie: CookieStatus | null;
  cookieLoading: boolean;
  jobs: JobListResponse | null;
  channels: ChannelListResponse | null;
  collections: CollectionItem[];
  onChanged: () => void;
  /** A sec_user_id from the route (`#/?channel=`): that row is scrolled to and highlighted. */
  highlightChannel?: string;
}

/** A download job that ended in an error; cancelled is the admin's own choice, not an error. */
const FAILED_JOB_STATUSES: readonly string[] = ['blocked', 'failed'];

export function ChannelsPanel({ cookie, cookieLoading, jobs, channels, collections, onChanged, highlightChannel }: ChannelsPanelProps) {
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const highlightRef = useRef<HTMLLIElement | null>(null);
  const scrolledTo = useRef<string | null>(null);
  const highlightShown = Boolean(highlightChannel && channels?.items.some((c) => c.sec_user_id === highlightChannel));

  // Once per channel in the route, as soon as its row exists: a poll's new list must not jump again.
  useEffect(() => {
    if (!highlightChannel) {
      // Off the channel link: following it again later scrolls again.
      scrolledTo.current = null;
      return;
    }
    if (!highlightShown || scrolledTo.current === highlightChannel) return;
    scrolledTo.current = highlightChannel;
    // jsdom has no scrollIntoView.
    highlightRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [highlightChannel, highlightShown]);

  function withPending(id: string, run: () => Promise<unknown>) {
    setPendingIds((prev) => new Set(prev).add(id));
    setError(null);
    void run()
      .then(onChanged)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() =>
        setPendingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        }),
      );
  }

  async function handleCreate(url: string, options: JobFormOptions) {
    if (isVideoUrl(url)) {
      // One video: "Localize ngay" decides whether it is held after the download.
      // Unchecked follows the channel's switch (omitted); it does not force a hold.
      await createVideo(url, options.localizeNow ? true : undefined, options.collectionId);
    } else {
      // Unchecked leaves the channel's current switch alone instead of turning it off.
      await createJob(url, options.autoLocalize ? true : undefined, options.collectionId);
    }
    onChanged();
  }

  return (
    <div className="grid grid-cols-1 gap-3 sm:gap-4 xl:grid-cols-12">
      <section aria-labelledby="download-title" className="card flex min-w-0 flex-col gap-3 xl:col-span-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="download-title" className="card-title">
            Tải link mới
          </h2>
          <CookieBadge status={cookie} loading={cookieLoading} />
        </div>
        <JobForm onSubmit={handleCreate} collections={collections} />
        {error ? (
          <p role="alert" className="text-xs text-status-error-text">
            {error}
          </p>
        ) : null}
      </section>

      <div className="flex min-w-0 flex-col gap-3 sm:gap-4 xl:col-span-7">
        <section aria-labelledby="jobs-title" className="card flex flex-col gap-3">
          <h2 id="jobs-title" className="card-title">
            Job tải gần đây
          </h2>
          {(jobs?.items ?? []).length === 0 ? (
            <p className="text-sm text-text-secondary">Chưa có job nào.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {(jobs?.items ?? []).map((job) => (
                <JobCard
                  key={job.job_id}
                  job={job}
                  onCancel={(id) => withPending(id, () => cancelJob(id))}
                  onRetry={(id) => withPending(id, () => retryJob(id))}
                  actionPending={pendingIds.has(job.job_id)}
                />
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby="channels-title" className="card flex flex-col gap-3">
          <h2 id="channels-title" className="card-title">
            Kênh đã theo dõi
          </h2>
          {channels && channels.items.length > 0 ? (
            <ul className="divide-y divide-border-subtle/60">
              {channels.items.map((c) => {
                const highlighted = c.sec_user_id === highlightChannel;
                const failedJob = c.latest_job && FAILED_JOB_STATUSES.includes(c.latest_job.status) ? c.latest_job : null;
                return (
                  <li
                    key={c.sec_user_id}
                    ref={highlighted ? highlightRef : undefined}
                    data-testid="channel-row"
                    data-sec-user-id={c.sec_user_id}
                    aria-current={highlighted ? 'true' : undefined}
                    className={`flex flex-wrap items-center justify-between gap-2 py-2 text-sm ${
                      highlighted ? 'rounded bg-primary-container/30 px-2 ring-2 ring-primary' : ''
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="break-all font-medium text-text-primary">{c.nickname ?? c.sec_user_id}</p>
                      <p className="font-mono text-xs text-text-muted">
                        {c.total} video, đồng bộ {formatDateTime(c.last_synced_at)}
                      </p>
                      {failedJob?.error ? <p className="text-xs text-status-error-text">{failedJob.error}</p> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      {failedJob ? (
                        <button
                          type="button"
                          className="btn btn-neutral"
                          disabled={pendingIds.has(failedJob.id)}
                          onClick={() => withPending(failedJob.id, () => retryJob(failedJob.id))}
                        >
                          Thử lại job
                        </button>
                      ) : null}
                      <label className="inline-flex min-h-11 items-center gap-2 text-xs text-text-secondary">
                        <input
                          type="checkbox"
                          className="h-5 w-5"
                          checked={c.followed}
                          disabled={pendingIds.has(c.sec_user_id)}
                          onChange={(e) => withPending(c.sec_user_id, () => setFollowed(c.sec_user_id, e.target.checked))}
                        />
                        Follow
                      </label>
                      <label className="inline-flex min-h-11 items-center gap-2 text-xs text-text-secondary">
                        <input
                          type="checkbox"
                          className="h-5 w-5"
                          checked={c.auto_localize}
                          disabled={pendingIds.has(c.sec_user_id)}
                          onChange={(e) => withPending(c.sec_user_id, () => setAutoLocalize(c.sec_user_id, e.target.checked))}
                        />
                        Tự localize
                      </label>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-text-secondary">Chưa có kênh nào.</p>
          )}
        </section>
      </div>
    </div>
  );
}
