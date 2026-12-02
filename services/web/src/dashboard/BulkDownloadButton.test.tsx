import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMediaLinks } from '../api/client';
import { BulkActionBar } from './BulkActionBar';
import { BulkDownloadButton } from './BulkDownloadButton';
import { collection, item } from './test-fixtures';

vi.mock('../api/client', () => ({ getMediaLinks: vi.fn() }));

const rendered = item({ stage: 'rendered', current_gen: 5, episode: { number: 2, source: 'desc', compilation: null } });
const published = item({ aweme_id: '7002', stage: 'published', current_gen: 2, episode: { number: 1, source: 'douyin', compilation: null } });
const held = item({ aweme_id: '7003', stage: 'held', current_gen: null });
const fetchMedia = vi.fn();
let downloads: string[];

beforeEach(() => {
  downloads = [];
  vi.mocked(getMediaLinks).mockImplementation(async (id) => [{ kind: 'final', available: true, url: `/media/${id}` }]);
  fetchMedia.mockResolvedValue({ ok: true, blob: async () => new Blob(['mp4']) });
  vi.stubGlobal('fetch', fetchMedia);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:video');
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: InstanceType<typeof window.HTMLAnchorElement>) {
    downloads.push(this.download);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('bulk browser downloads', () => {
  it('is available in the bulk bar even when saving to the collection folder is disabled', async () => {
    render(<BulkActionBar selected={[rendered, published, held]} busy={false} onRun={vi.fn()} onClear={vi.fn()} collections={[collection({ save_subdir: null })]} onMove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Lưu vào thư mục' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Tải về máy (2)' }));
    // Episode order, named by series and episode.
    await waitFor(() => expect(downloads).toEqual(['Kênh A - Tập 01 - g2.mp4', 'Kênh A - Tập 02 - g5.mp4']));
    expect(getMediaLinks).toHaveBeenNthCalledWith(1, '7002', 2, ['final']);
    expect(getMediaLinks).toHaveBeenNthCalledWith(2, '7001', 5, ['final']);
    expect(getMediaLinks).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('Bỏ qua 1 video chưa có bản cuối');
  });

  it('continues after missing finals, API failures and HTTP failures, reporting each video', async () => {
    vi.mocked(getMediaLinks)
      .mockResolvedValueOnce([{ kind: 'final', available: false }])
      .mockRejectedValueOnce(new Error('Mất kết nối'));
    fetchMedia.mockResolvedValueOnce({ ok: false, status: 404 });
    render(<BulkDownloadButton selected={[rendered, published, item({ aweme_id: '7004', stage: 'rendered' }), item({ aweme_id: '7005', stage: 'rendered' })]} busy={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Tải về máy (4)' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Đã gửi 1/4 video'));
    expect(downloads).toEqual(['Kênh A - 7005 - g1.mp4']);
    // Episode order: 7002 (tập 1) first, then 7001 (tập 2).
    expect(screen.getByRole('alert')).toHaveTextContent('7002: Chưa có bản MP4 cuối.');
    expect(screen.getByRole('alert')).toHaveTextContent('7001: Mất kết nối');
    expect(screen.getByRole('alert')).toHaveTextContent('7004: Không tải được MP4 (HTTP 404).');
  });

  it('downloads sequentially and prevents a second batch while a file is being read', async () => {
    let finish!: (value: Blob) => void;
    fetchMedia.mockResolvedValueOnce({ ok: true, blob: () => new Promise<Blob>((resolve) => { finish = resolve; }) });
    render(<BulkDownloadButton selected={[rendered, published]} busy={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Tải về máy (2)' }));
    expect(screen.getByRole('button', { name: 'Đang tải…' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Đang tải 1/2 video');
    expect(getMediaLinks).toHaveBeenCalledTimes(1);
    await act(async () => finish(new Blob(['mp4'])));
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Tải về máy (2)' })).toBeEnabled();
  });

  it('aborts on unmount without starting another file', async () => {
    let finish!: (value: Blob) => void;
    fetchMedia.mockResolvedValueOnce({ ok: true, blob: () => new Promise<Blob>((resolve) => { finish = resolve; }) });
    const view = render(<BulkDownloadButton selected={[rendered, published]} busy={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Tải về máy (2)' }));
    const signal = fetchMedia.mock.calls[0][1].signal as InstanceType<typeof window.AbortSignal>;
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish(new Blob(['mp4'])));
    expect(downloads).toHaveLength(0);
    expect(getMediaLinks).toHaveBeenCalledTimes(1);
  });

  it('is hidden without final videos and disabled while another action runs', () => {
    const view = render(<BulkDownloadButton selected={[held]} busy={false} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    view.rerender(<BulkDownloadButton selected={[rendered]} busy />);
    expect(screen.getByRole('button', { name: 'Tải về máy (1)' })).toBeDisabled();
  });
});
