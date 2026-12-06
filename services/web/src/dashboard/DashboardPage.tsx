import { useCallback, useMemo, useState } from 'react';
import { getCookieStatus, moveCollection } from '../api/client';
import type { DashboardActionName, VideoListQuery } from '../api/types';
import { usePolling } from '../hooks/usePolling';
import { NotificationsCard } from '../notifications/NotificationsCard';
import { ActionNotice } from './ActionNotice';
import { AutoQueueSwitch } from './AutoQueueSwitch';
import { BulkActionBar } from './BulkActionBar';
import { ChannelsPanel } from './ChannelsPanel';
import { CollectionsPanel } from './CollectionsPanel';
import { HealthBar } from './HealthBar';
import { EMPTY_FILTERS, PAGE_SIZE, PipelineTable, type PipelineFilters } from './PipelineTable';
import { useChannels, useCollections, useHealth, useJobs, useRenderCost, useVideoList } from './useDashboard';
import { useVideoActions } from './useVideoActions';

function queryOf(f: PipelineFilters): VideoListQuery {
  return {
    ...(f.stage ? { stage: f.stage } : {}),
    ...(f.q ? { q: f.q } : {}),
    ...(f.channel ? { channel: f.channel } : {}),
    ...(f.collection ? { collection: f.collection } : {}),
    ...(f.from ? { from: f.from } : {}),
    ...(f.to ? { to: f.to } : {}),
    limit: PAGE_SIZE,
    offset: f.offset,
  };
}

/** `channel` comes from `#/?channel=<sec_user_id>`: the channels panel scrolls to that row. */
export function DashboardPage({ channel }: { channel?: string } = {}) {
  const [filters, setFilters] = useState<PipelineFilters>(EMPTY_FILTERS);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const health = useHealth();
  const renderCost = useRenderCost();
  const list = useVideoList(useMemo(() => queryOf(filters), [filters]));
  const channels = useChannels();
  const jobs = useJobs();
  const collections = useCollections();
  const collectionItems = collections.data?.items ?? [];
  const cookieFetcher = useCallback(() => getCookieStatus(), []);
  const cookie = usePolling(cookieFetcher, 10_000, { pauseWhenHidden: true });

  const refreshList = list.refresh;
  const refreshChannels = channels.refresh;
  const refreshJobs = jobs.refresh;
  const refreshCollections = collections.refresh;
  const refreshAll = useCallback(() => {
    refreshList();
    refreshChannels();
    refreshJobs();
    refreshCollections();
  }, [refreshList, refreshChannels, refreshJobs, refreshCollections]);
  const [moveNotice, setMoveNotice] = useState<{ text: string; error: boolean } | null>(null);
  const actions = useVideoActions(refreshAll);

  const items = list.data?.items ?? [];
  const selectedItems = items.filter((i) => selected.has(i.aweme_id));

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function toggleAll(ids: string[], on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function runBulk(action: DashboardActionName) {
    const res = await actions.perform(action, selectedItems);
    // Videos that went through leave the selection; the skipped ones stay so the admin can see which.
    if (res) {
      const done = new Set(res.done);
      setSelected((prev) => new Set([...prev].filter((id) => !done.has(id))));
    }
  }

  function moveSelected(collectionId: string) {
    const ids = selectedItems.map((i) => i.aweme_id);
    const name = collectionItems.find((c) => c.id === collectionId)?.name ?? collectionId;
    setMoveNotice(null);
    void moveCollection(ids, collectionId)
      .then((res) => {
        const skipped = res.skipped.map((s) => `${s.aweme_id}: ${s.reason}`).join('; ');
        setMoveNotice({ text: `Đã chuyển ${res.done.length} video sang «${name}».${skipped ? ` Bỏ qua ${skipped}` : ''}`, error: false });
        const done = new Set(res.done);
        setSelected((prev) => new Set([...prev].filter((id) => !done.has(id))));
      })
      .catch((err: unknown) => setMoveNotice({ text: `Không chuyển được collection: ${err instanceof Error ? err.message : String(err)}`, error: true }))
      .finally(refreshAll);
  }

  return (
    <div className="flex flex-col gap-3 sm:gap-4">
      <header className="flex flex-col gap-3">
        <h1 className="text-xl font-bold tracking-tight text-text-primary">Bảng điều khiển</h1>
        <HealthBar health={health.data} error={health.error} cost={renderCost.data} />
        <AutoQueueSwitch />
      </header>

      <NotificationsCard />

      <ActionNotice runner={actions.runner} />
      {moveNotice ? (
        <p role="status" data-testid="move-notice" className={`text-xs ${moveNotice.error ? 'text-status-error-text' : 'text-text-secondary'}`}>
          {moveNotice.text}
        </p>
      ) : null}

      <PipelineTable
        data={list.data}
        error={list.error}
        filters={filters}
        onFiltersChange={(next) => {
          setFilters(next);
          setSelected(new Set());
        }}
        channels={channels.data?.items ?? []}
        collections={collectionItems}
        selected={selected}
        onToggle={toggle}
        onToggleAll={toggleAll}
      />

      <BulkActionBar
        selected={selectedItems}
        busy={actions.runner.busy}
        onRun={(a) => void runBulk(a)}
        onClear={() => setSelected(new Set())}
        collections={collectionItems}
        onMove={moveSelected}
      />

      <ChannelsPanel
        cookie={cookie.data}
        cookieLoading={cookie.loading}
        jobs={jobs.data}
        channels={channels.data}
        collections={collectionItems}
        onChanged={refreshAll}
        highlightChannel={channel}
      />
      <CollectionsPanel
        collections={collections.data?.items ?? null}
        error={collections.error}
        onChanged={refreshCollections}
        activeId={filters.collection}
        onOpen={(id) => {
          setFilters({ ...EMPTY_FILTERS, collection: id });
          setSelected(new Set());
          // jsdom has no scrollIntoView.
          document.getElementById('pipeline-title')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }}
        onDeleted={(id) => {
          if (filters.collection === id) setFilters({ ...filters, collection: '', offset: 0 });
        }}
      />
      {actions.dialog}
    </div>
  );
}
