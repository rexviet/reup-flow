import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import App, { routeFromHash } from './App';
import * as client from './api/client';
import { detail, emptyChannels, emptyNotifications, health, item, list } from './dashboard/test-fixtures';

vi.mock('./api/client');

beforeEach(() => {
  vi.mocked(client.getCookieStatus).mockResolvedValue({ present: true, age_seconds: 60, last_ok_at: null });
  vi.mocked(client.listJobs).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
  vi.mocked(client.getHealth).mockResolvedValue(health());
  vi.mocked(client.getDashboardVideos).mockResolvedValue(list([item()]));
  vi.mocked(client.getNotifications).mockResolvedValue(emptyNotifications);
  vi.mocked(client.getChannels).mockResolvedValue(emptyChannels);
  vi.mocked(client.getDashboardVideo).mockResolvedValue(detail());
  vi.mocked(client.getMediaLinks).mockResolvedValue([]);
});

afterEach(() => {
  vi.resetAllMocks();
  window.location.hash = '';
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('routeFromHash', () => {
  it('opens the detail page only for a numeric aweme id', () => {
    expect(routeFromHash('#/video/7001')).toEqual({ page: 'video', awemeId: '7001' });
    expect(routeFromHash('#/video/abc')).toEqual({ page: 'dashboard' });
    expect(routeFromHash('#workspace')).toEqual({ page: 'dashboard' });
    expect(routeFromHash('')).toEqual({ page: 'dashboard' });
  });

  it('opens the products page and the review page of one match request', () => {
    expect(routeFromHash('#/products')).toEqual({ page: 'products' });
    expect(routeFromHash('#/products/match/0b6f1a52-6c1e-4d5e-9a7b-3c2d1e0f9a8b')).toEqual({
      page: 'match',
      matchId: '0b6f1a52-6c1e-4d5e-9a7b-3c2d1e0f9a8b',
    });
    expect(routeFromHash('#/products/match/not-a-uuid')).toEqual({ page: 'dashboard' });
    expect(routeFromHash('#/products/x')).toEqual({ page: 'dashboard' });
  });

  it('opens the outfit list and one outfit project by uuid (lowercased, as the API answers ids)', () => {
    expect(routeFromHash('#/outfit')).toEqual({ page: 'outfit' });
    expect(routeFromHash('#/outfit/0B6F1A52-6C1E-4D5E-9A7B-3C2D1E0F9A8B')).toEqual({
      page: 'outfit',
      projectId: '0b6f1a52-6c1e-4d5e-9a7b-3c2d1e0f9a8b',
    });
    expect(routeFromHash('#/outfit/not-a-uuid')).toEqual({ page: 'dashboard' });
  });

  it('opens the notifications page and reads the channel of a dashboard link', () => {
    expect(routeFromHash('#/notifications')).toStrictEqual({ page: 'notifications' });
    expect(routeFromHash('#/?channel=MS4wLjABAAAA-x_y')).toStrictEqual({ page: 'dashboard', channel: 'MS4wLjABAAAA-x_y' });
    expect(routeFromHash('#/?channel=a%2Bb')).toStrictEqual({ page: 'dashboard', channel: 'a+b' });
    expect(routeFromHash('#/?channel=')).toStrictEqual({ page: 'dashboard' });
    expect(routeFromHash('#/?other=1')).toStrictEqual({ page: 'dashboard' });
    expect(routeFromHash('#/notifications/x')).toStrictEqual({ page: 'dashboard' });
  });
});

describe('App', () => {
  it('is a single dashboard page: health, notifications, pipeline and the download area, with no old tabs', async () => {
    render(<App />);
    await flush();
    expect(screen.getByTestId('health-bar')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Thông báo' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /cần xử lý/i })).toBeNull();
    expect(client.getNotifications).toHaveBeenCalledWith({ limit: 10 });
    expect(screen.getByRole('heading', { name: /pipeline/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/url profile/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Workspace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(client.getDashboardVideo).not.toHaveBeenCalled();
  });

  it('shows the notifications page for #/notifications, 50 at a time', async () => {
    window.location.hash = '#/notifications';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: 'Thông báo', level: 1 })).toBeInTheDocument();
    expect(client.getNotifications).toHaveBeenCalledWith({ limit: 50 });
    expect(client.getDashboardVideos).not.toHaveBeenCalled();
  });

  it('highlights the channel of #/?channel=<sec_user_id> on the dashboard', async () => {
    vi.mocked(client.getChannels).mockResolvedValue({
      items: [
        { sec_user_id: 'sec1', nickname: 'Kênh A', auto_localize: false, followed: false, last_synced_at: null, latest_job: null, total: 1, counts_by_stage: {} as never },
        { sec_user_id: 'sec2', nickname: 'Kênh B', auto_localize: false, followed: true, last_synced_at: null, latest_job: null, total: 1, counts_by_stage: {} as never },
      ],
      sources: { postgres: 'ok', temporal: 'ok' },
    });
    window.location.hash = '#/?channel=sec2';
    render(<App />);
    await flush();
    const rows = screen.getAllByTestId('channel-row');
    expect(rows.find((r) => r.getAttribute('data-sec-user-id') === 'sec2')).toHaveAttribute('aria-current', 'true');
    expect(rows.find((r) => r.getAttribute('data-sec-user-id') === 'sec1')).not.toHaveAttribute('aria-current');
  });

  it('shows the products page for #/products', async () => {
    window.location.hash = '#/products';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: 'Gợi ý sản phẩm' })).toBeInTheDocument();
    expect(client.getDashboardVideos).not.toHaveBeenCalled();
  });

  it('shows the detail page for #/video/<aweme> and goes back on hashchange', async () => {
    window.location.hash = '#/video/7001';
    render(<App />);
    await flush();
    expect(client.getDashboardVideo).toHaveBeenCalledWith('7001');
    expect(screen.getByRole('heading', { name: '7001' })).toBeInTheDocument();

    await act(async () => {
      window.location.hash = '#/';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await flush();
    expect(screen.getByRole('heading', { name: /pipeline/i })).toBeInTheDocument();
  });
});
