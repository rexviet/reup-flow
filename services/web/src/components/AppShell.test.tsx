import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AppShell, navEntries } from './AppShell';

describe('AppShell', () => {
  it('lists only real routes: the dashboard, products, outfit, plus the open video while on its page', () => {
    const home = navEntries({ page: 'dashboard' });
    expect(home.map((e) => e.href)).toEqual(['#/', '#/products', '#/outfit']);
    expect(home.map((e) => e.current)).toEqual([true, false, false]);
    const onVideo = navEntries({ page: 'video', awemeId: '7001' });
    expect(onVideo.map((e) => e.href)).toEqual(['#/', '#/products', '#/outfit', '#/video/7001']);
    expect(onVideo.map((e) => e.current)).toEqual([false, false, false, true]);
  });

  it('keeps "Sản phẩm" current on its page and adds the open review page', () => {
    expect(navEntries({ page: 'products' }).map((e) => e.current)).toEqual([false, true, false]);
    const onMatch = navEntries({ page: 'match', matchId: 'm-1' });
    expect(onMatch.map((e) => e.href)).toEqual(['#/', '#/products', '#/outfit', '#/products/match/m-1']);
    expect(onMatch.map((e) => e.current)).toEqual([false, false, false, true]);
  });

  it('keeps "Đổi trang phục" current on the list and inside a project', () => {
    expect(navEntries({ page: 'outfit' }).map((e) => e.current)).toEqual([false, false, true]);
    expect(navEntries({ page: 'outfit', projectId: 'p-1' }).map((e) => e.current)).toEqual([false, false, true]);
  });

  it('marks the current page for assistive tech and renders the page content', () => {
    render(
      <AppShell route={{ page: 'video', awemeId: '7001' }}>
        <p>nội dung</p>
      </AppShell>,
    );
    expect(screen.getByText('nội dung')).toBeInTheDocument();
    const current = screen.getAllByRole('link', { name: 'Video 7001', hidden: true });
    for (const link of current) expect(link).toHaveAttribute('aria-current', 'page');
    for (const link of screen.getAllByRole('link', { name: 'Bảng điều khiển', hidden: true })) expect(link).not.toHaveAttribute('aria-current');
  });
});
