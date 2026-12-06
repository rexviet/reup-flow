import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeNotificationsServer, notification } from './fake-notifications-server';
import { NotificationsCard } from './NotificationsCard';

let server: FakeNotificationsServer;

beforeEach(() => {
  server = new FakeNotificationsServer();
  vi.stubGlobal('fetch', server.fetch);
  window.location.hash = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = '';
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

/** Twelve unread, one second apart; the newest is `Thông báo 12`. */
function seedTwelve() {
  server.notifications = Array.from({ length: 12 }, (_, i) =>
    notification({ title: `Mục ${i + 1}`, created_at: new Date(Date.UTC(2026, 11, 6, 2, 0, i)).toISOString() }),
  );
}

function rowTitled(title: string) {
  return screen.getAllByTestId('notification-row').find((r) => within(r).queryByText(title))!;
}

describe('NotificationsCard', () => {
  it('shows the 10 newest and the unread count from the server, not from the rows shown', async () => {
    seedTwelve();
    render(<NotificationsCard />);
    await flush();
    expect(screen.getByRole('heading', { name: 'Thông báo' })).toBeInTheDocument();
    expect(screen.getAllByTestId('notification-row')).toHaveLength(10);
    expect(screen.getByTestId('unread-count')).toHaveTextContent('12 chưa đọc');
    expect(screen.getAllByTestId('notification-row')[0]).toHaveTextContent('Mục 12');
    expect(screen.getByRole('link', { name: 'Xem thêm' })).toHaveAttribute('href', '#/notifications');
    expect(server.callsTo('GET', /^\/api\/notifications$/)[0].query.get('limit')).toBe('10');
  });

  it('says there is nothing yet and hides mark-all when nothing is unread', async () => {
    render(<NotificationsCard />);
    await flush();
    expect(screen.getByText('Chưa có thông báo')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Đánh dấu tất cả đã đọc' })).toBeNull();
  });

  it('marks an unread row read, drops the count by one and opens the video, from the keyboard too', async () => {
    seedTwelve();
    server.notifications[11].target = { type: 'video', ref: '7123' };
    render(<NotificationsCard />);
    await flush();

    const row = rowTitled('Mục 12');
    expect(row).toHaveAttribute('data-unread', 'true');
    row.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByTestId('unread-count')).toHaveTextContent('11 chưa đọc');
    await flush();
    // An in-app page opens once the read is stored: leaving earlier would hide a failure.
    expect(window.location.hash).toBe('#/video/7123');
    expect(server.callsTo('POST', /\/read$/).map((c) => c.path)).toEqual([`/api/notifications/${server.notifications[11].id}/read`]);
    expect(rowTitled('Mục 12')).toHaveAttribute('data-unread', 'false');
    expect(screen.getByTestId('unread-count')).toHaveTextContent('11 chưa đọc');
  });

  it('opens a channel target on the dashboard with the channel in the hash', async () => {
    server.notifications = [notification({ title: 'Kênh', target: { type: 'channel', ref: 'MS4wLjABAAAA-x_y' } })];
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(rowTitled('Kênh'));
    await flush();
    expect(window.location.hash).toBe('#/?channel=MS4wLjABAAAA-x_y');
  });

  it('opens an external Douyin target in a new tab without opener, and still marks it read', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const url = 'https://www.douyin.com/video/7300000000000000001';
    server.notifications = [notification({ title: 'Video mới', kind: 'channel_new_video', target: { type: 'external', ref: url } })];
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(rowTitled('Video mới'));
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    expect(window.location.hash).toBe('');
    await flush();
    expect(server.notifications[0].read_at).not.toBeNull();
  });

  it('does not open, nor mark read, a non-https external target', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    server.notifications = [notification({ title: 'Lạ', target: { type: 'external', ref: 'javascript:alert(1)' } })];
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(rowTitled('Lạ'));
    await flush();
    expect(open).not.toHaveBeenCalled();
    expect(server.callsTo('POST', /\/read$/)).toHaveLength(0);
  });

  it('stays on the page and says why when the read of a video notification fails', async () => {
    server.notifications = [notification({ title: 'Video', target: { type: 'video', ref: '7200' } })];
    server.failNext('POST', /\/read$/, { status: 500, message: 'db down' });
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(rowTitled('Video'));
    await flush();
    expect(window.location.hash).toBe('');
    expect(rowTitled('Video')).toHaveAttribute('data-unread', 'true');
    expect(screen.getByTestId('action-notice')).toHaveTextContent(/db down/);
  });

  it('tells assistive tech that an external row opens a new tab', async () => {
    server.notifications = [notification({ title: 'Ngoài', target: { type: 'external', ref: 'https://www.douyin.com/video/1' } })];
    render(<NotificationsCard />);
    await flush();
    expect(rowTitled('Ngoài')).toHaveAccessibleName(/mở ở tab mới/);
  });

  it('a row already read navigates without another read call', async () => {
    server.notifications = [notification({ title: 'Cũ', read_at: '2026-12-06T02:30:00.000Z', resolved_at: '2026-12-06T02:30:00.000Z' })];
    render(<NotificationsCard />);
    await flush();
    const row = rowTitled('Cũ');
    expect(row).toHaveAttribute('data-unread', 'false');
    expect(within(row).getByText('đã xử lý')).toBeInTheDocument();
    await userEvent.click(row);
    expect(window.location.hash).toBe('#/video/7001');
    expect(server.callsTo('POST', /\/read$/)).toHaveLength(0);
  });

  it.each([
    ['a 500', { status: 500, message: 'db down' }, /db down/],
    ['a network error', 'network' as const, /Failed to fetch/],
  ])('puts the row back to unread and says why when read fails with %s', async (_label, failure, why) => {
    seedTwelve();
    server.notifications[11].target = { type: 'channel', ref: 'sec1' };
    server.failNext('POST', /\/read$/, failure);
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(rowTitled('Mục 12'));
    await flush();
    expect(rowTitled('Mục 12')).toHaveAttribute('data-unread', 'true');
    expect(screen.getByTestId('unread-count')).toHaveTextContent('12 chưa đọc');
    expect(screen.getByTestId('action-notice')).toHaveTextContent(why);
  });

  it('mark-all sends the server as_of from the list, so a notification created later stays unread', async () => {
    seedTwelve();
    server.now = '2026-12-06T02:59:00.000Z';
    render(<NotificationsCard />);
    await flush();
    // Created after the list the user saw; the server clock moved on too.
    server.notifications.push(notification({ title: 'Mới hơn', created_at: '2026-12-06T02:59:30.000Z' }));
    server.now = '2026-12-06T03:00:00.000Z';

    await userEvent.click(screen.getByRole('button', { name: 'Đánh dấu tất cả đã đọc' }));
    await flush();
    expect(server.callsTo('POST', /read-all$/).map((c) => c.body)).toEqual([{ as_of: '2026-12-06T02:59:00.000Z' }]);
    expect(screen.getByTestId('unread-count')).toHaveTextContent('1 chưa đọc');
    expect(rowTitled('Mới hơn')).toHaveAttribute('data-unread', 'true');
  });

  it('mark-all brings the count to 0 after the reload, and says so when it fails', async () => {
    seedTwelve();
    server.failNext('POST', /read-all$/, { status: 503, message: 'tạm hỏng' });
    render(<NotificationsCard />);
    await flush();
    await userEvent.click(screen.getByRole('button', { name: 'Đánh dấu tất cả đã đọc' }));
    await flush();
    expect(screen.getByTestId('action-notice')).toHaveTextContent(/tạm hỏng/);
    expect(screen.getByTestId('unread-count')).toHaveTextContent('12 chưa đọc');

    await userEvent.click(screen.getByRole('button', { name: 'Đánh dấu tất cả đã đọc' }));
    await flush();
    expect(screen.getByTestId('unread-count')).toHaveTextContent('0 chưa đọc');
    expect(screen.queryByRole('button', { name: 'Đánh dấu tất cả đã đọc' })).toBeNull();
  });
});
