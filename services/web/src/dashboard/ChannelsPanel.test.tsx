import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelItem, ChannelListResponse } from '../api/types';
import { FakeNotificationsServer } from '../notifications/fake-notifications-server';
import { ChannelsPanel } from './ChannelsPanel';
import { counts } from './test-fixtures';

let server: FakeNotificationsServer;

function channel(over: Partial<ChannelItem> = {}): ChannelItem {
  return {
    sec_user_id: 'sec1',
    nickname: 'Kênh A',
    auto_localize: false,
    followed: false,
    last_synced_at: null,
    latest_job: null,
    total: 3,
    counts_by_stage: counts(),
    ...over,
  };
}

function job(id: string, status: string) {
  return { id, status, created_at: '2026-12-06T01:00:00.000Z', total_videos: 5, downloaded_count: 2, failed_count: 3, error: 'blocked by Douyin' };
}

beforeEach(() => {
  server = new FakeNotificationsServer();
  vi.stubGlobal('fetch', server.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

function renderPanel(items: ChannelItem[], highlightChannel?: string, onChanged = vi.fn()) {
  server.channels = items;
  const channels: ChannelListResponse = { items, sources: { postgres: 'ok', temporal: 'ok' } };
  const utils = render(
    <ChannelsPanel
      cookie={null}
      cookieLoading={false}
      jobs={null}
      channels={channels}
      collections={[]}
      onChanged={onChanged}
      highlightChannel={highlightChannel}
    />,
  );
  return { ...utils, onChanged };
}

function row(secUserId: string) {
  return screen.getAllByTestId('channel-row').find((r) => r.getAttribute('data-sec-user-id') === secUserId)!;
}

describe('ChannelsPanel follow and retry', () => {
  it('turns Follow on with PATCH { followed: true } and reflects the stored switch', async () => {
    const { onChanged } = renderPanel([channel({ sec_user_id: 'sec1' }), channel({ sec_user_id: 'sec2', followed: true })]);
    expect(within(row('sec2')).getByLabelText('Follow')).toBeChecked();
    const box = within(row('sec1')).getByLabelText('Follow');
    expect(box).not.toBeChecked();

    await userEvent.click(box);
    await flush();
    expect(server.callsTo('PATCH', /^\/api\/profiles\//).map((c) => [c.path, c.body])).toEqual([['/api/profiles/sec1', { followed: true }]]);
    expect(server.channels[0].followed).toBe(true);
    expect(onChanged).toHaveBeenCalled();
  });

  it('shows the server reason when the follow switch fails', async () => {
    server.failNext('PATCH', /^\/api\/profiles\//, { status: 404, message: 'profile sec1 not found' });
    const { onChanged } = renderPanel([channel()]);
    await userEvent.click(within(row('sec1')).getByLabelText('Follow'));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('profile sec1 not found');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('offers Thử lại job only on a channel whose download job failed, and retries that job', async () => {
    renderPanel([
      channel({ sec_user_id: 'sec1', latest_job: job('j-failed', 'failed') }),
      channel({ sec_user_id: 'sec2', latest_job: job('j-done', 'completed') }),
      channel({ sec_user_id: 'sec3', latest_job: job('j-blocked', 'blocked') }),
    ]);
    expect(within(row('sec2')).queryByRole('button', { name: 'Thử lại job' })).toBeNull();
    expect(within(row('sec3')).getByRole('button', { name: 'Thử lại job' })).toBeInTheDocument();

    await userEvent.click(within(row('sec1')).getByRole('button', { name: 'Thử lại job' }));
    await flush();
    expect(server.retried).toEqual(['j-failed']);
  });

  it('scrolls to and highlights the channel named in the route, once', async () => {
    const scroll = vi.fn();
    const original = window.HTMLElement.prototype.scrollIntoView;
    window.HTMLElement.prototype.scrollIntoView = scroll;
    try {
    const { rerender } = renderPanel([channel({ sec_user_id: 'sec1' }), channel({ sec_user_id: 'sec2', nickname: 'Kênh B' })], 'sec2');
    expect(row('sec2')).toHaveAttribute('aria-current', 'true');
    expect(row('sec1')).not.toHaveAttribute('aria-current');
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(row('sec2'));

    // A poll hands over a fresh list: no second jump.
    rerender(
      <ChannelsPanel
        cookie={null}
        cookieLoading={false}
        jobs={null}
        channels={{ items: [channel({ sec_user_id: 'sec1' }), channel({ sec_user_id: 'sec2' })], sources: { postgres: 'ok', temporal: 'ok' } }}
        collections={[]}
        onChanged={vi.fn()}
        highlightChannel="sec2"
      />,
    );
    expect(scroll).toHaveBeenCalledTimes(1);

    // The list goes away for a poll and comes back: still no second jump.
    const props = { cookie: null, cookieLoading: false, jobs: null, collections: [], onChanged: vi.fn() };
    const list = { items: [channel({ sec_user_id: 'sec1' }), channel({ sec_user_id: 'sec2' })], sources: { postgres: 'ok' as const, temporal: 'ok' as const } };
    rerender(<ChannelsPanel {...props} channels={null} highlightChannel="sec2" />);
    rerender(<ChannelsPanel {...props} channels={list} highlightChannel="sec2" />);
    expect(scroll).toHaveBeenCalledTimes(1);

    // Leaving the channel link and following it again scrolls again.
    rerender(<ChannelsPanel {...props} channels={list} />);
    rerender(<ChannelsPanel {...props} channels={list} highlightChannel="sec2" />);
    expect(scroll).toHaveBeenCalledTimes(2);
    } finally {
      window.HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
