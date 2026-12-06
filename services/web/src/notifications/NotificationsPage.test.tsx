import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeNotificationsServer, notification } from './fake-notifications-server';
import { NotificationsPage } from './NotificationsPage';

let server: FakeNotificationsServer;

beforeEach(() => {
  server = new FakeNotificationsServer();
  vi.stubGlobal('fetch', server.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = '';
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

function shownIds(): string[] {
  return screen.getAllByTestId('notification-row').map((r) => r.getAttribute('data-id')!);
}

describe('NotificationsPage', () => {
  it('loads 50 at a time with no duplicate or gap, even across equal created_at, and hides Tải thêm on the last page', async () => {
    // 120 rows, two per timestamp: a page boundary falls between rows that share created_at.
    server.notifications = Array.from({ length: 120 }, (_, i) =>
      notification({ created_at: new Date(Date.UTC(2026, 11, 6, 0, 0, Math.floor(i / 2))).toISOString() }),
    );
    render(<NotificationsPage />);
    await flush();

    expect(screen.getByRole('heading', { name: 'Thông báo' })).toBeInTheDocument();
    expect(screen.getByTestId('unread-count')).toHaveTextContent('120 chưa đọc');
    expect(screen.getByRole('button', { name: 'Đánh dấu tất cả đã đọc' })).toBeInTheDocument();
    expect(shownIds()).toHaveLength(50);

    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    await flush();
    expect(shownIds()).toHaveLength(100);

    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    await flush();
    const ids = shownIds();
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    expect([...ids].sort()).toEqual(server.notifications.map((n) => n.id).sort());
    expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();

    const pages = server.callsTo('GET', /^\/api\/notifications$/).filter((c) => c.query.has('before'));
    expect(pages.map((c) => c.query.get('limit'))).toEqual(['50', '50']);
  });

  it('keeps loaded pages while the first page polls, and shows a new notification on top', async () => {
    // Fake timers from the start, so the poll's interval is one the test can move.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      server.notifications = Array.from({ length: 60 }, (_, i) =>
        notification({ created_at: new Date(Date.UTC(2026, 11, 6, 0, 0, i)).toISOString() }),
      );
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<NotificationsPage />);
      await flush();
      await user.click(screen.getByRole('button', { name: 'Tải thêm' }));
      await flush();
      expect(shownIds()).toHaveLength(60);

      const fresh = notification({ created_at: '2026-12-06T01:00:00.000Z' });
      server.notifications.push(fresh);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await flush();
      const ids = shownIds();
      expect(ids).toHaveLength(61);
      expect(ids[0]).toBe(fresh.id);
      expect(new Set(ids).size).toBe(61);

      // Over two polls, 50 more push `fresh` off the first page; it was only ever on a polled first page.
      server.notifications.push(
        ...Array.from({ length: 49 }, (_, i) => notification({ created_at: new Date(Date.UTC(2026, 11, 6, 2, 0, i)).toISOString() })),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await flush();
      server.notifications.push(notification({ created_at: '2026-12-06T02:01:00.000Z' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await flush();
      const after = shownIds();
      expect(after).toHaveLength(111);
      expect(after).toContain(fresh.id);
      expect(new Set(after).size).toBe(111);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reading a row past the first page drops the count by exactly one, also after the next poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      server.notifications = Array.from({ length: 60 }, (_, i) =>
        notification({ title: `Mục ${i}`, created_at: new Date(Date.UTC(2026, 11, 6, 0, 0, i)).toISOString(), target: { type: 'channel', ref: 'sec1' } }),
      );
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<NotificationsPage />);
      await flush();
      await user.click(screen.getByRole('button', { name: 'Tải thêm' }));
      await flush();
      const oldest = screen.getAllByTestId('notification-row').at(-1)!;
      expect(oldest).toHaveTextContent('Mục 0');
      // The server clock moves on before the read, as the database's would.
      server.now = '2026-12-06T03:00:05.000Z';
      await user.click(oldest);
      await flush();
      expect(screen.getByTestId('unread-count')).toHaveTextContent('59 chưa đọc');

      server.now = '2026-12-06T03:00:10.000Z';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await flush();
      expect(screen.getByTestId('unread-count')).toHaveTextContent('59 chưa đọc');
      expect(screen.getAllByTestId('notification-row').at(-1)).toHaveAttribute('data-unread', 'false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a burst larger than a page between two polls does not leave a gap: the list starts again from the top', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      server.notifications = Array.from({ length: 60 }, (_, i) =>
        notification({ created_at: new Date(Date.UTC(2026, 11, 6, 0, 0, i)).toISOString() }),
      );
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<NotificationsPage />);
      await flush();
      await user.click(screen.getByRole('button', { name: 'Tải thêm' }));
      await flush();
      expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();

      // The first sweep after a deploy, or a tab hidden for a while: 60 new ones at once.
      server.notifications.push(
        ...Array.from({ length: 60 }, (_, i) => notification({ created_at: new Date(Date.UTC(2026, 11, 6, 1, 0, i)).toISOString() })),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100);
      });
      await flush();
      while (screen.queryByRole('button', { name: 'Tải thêm' })) {
        await user.click(screen.getByRole('button', { name: 'Tải thêm' }));
        await flush();
      }
      const ids = shownIds();
      expect(ids).toHaveLength(120);
      expect(new Set(ids).size).toBe(120);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when loading more fails, and the button still works afterwards', async () => {
    server.notifications = Array.from({ length: 55 }, (_, i) =>
      notification({ created_at: new Date(Date.UTC(2026, 11, 6, 0, 0, i)).toISOString() }),
    );
    render(<NotificationsPage />);
    await flush();
    server.failNext('GET', /^\/api\/notifications$/, { status: 500, message: 'db down' });
    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent(/db down/);
    expect(shownIds()).toHaveLength(50);

    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    await flush();
    expect(shownIds()).toHaveLength(55);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when the list cannot be loaded at all', async () => {
    server.failNext('GET', /^\/api\/notifications$/, 'network');
    render(<NotificationsPage />);
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent(/Failed to fetch/);
  });
});
