import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../api/client';
import type { MatchCandidate, MatchDetail } from '../api/types';
import { COVER_REFRESH_LEAD_MS, MatchReview } from './MatchReview';
import { MATCH_POLL_MS } from './format';

vi.mock('../api/client');

const MATCH_ID = '0b6f1a52-6c1e-4d5e-9a7b-3c2d1e0f9a8b';

function candidate(over: Partial<MatchCandidate> = {}): MatchCandidate {
  return {
    aweme_id: '7001',
    rank: 1,
    score: 2.31,
    text_tier: 2,
    image_score: 0.311,
    matched_tokens: ['bfm-045kn', '小熊'],
    desc: '小熊辅食机 BFM-045KN 开箱',
    duration_s: 42,
    likes: 12_300,
    author: 'mẹ bỉm',
    query: '小熊 辅食机',
    url: 'https://www.douyin.com/video/7001',
    cover_url: 'http://api.test/api/dashboard/media/tok1',
    cover_expires_at: '2026-11-27T01:00:00.000Z',
    approved_at: null,
    ...over,
  };
}

function detail(over: Partial<MatchDetail> = {}): MatchDetail {
  return {
    id: MATCH_ID,
    item_id: '26293993569',
    shop_id: '299293784',
    product: {
      name: 'Máy xay ăn dặm Bear BFM-045KN',
      category: null,
      price: 649_000,
      image_url: 'https://cf.shopee.vn/file/bear',
      link: 'https://shopee.vn/product/299293784/26293993569',
    },
    state: 'done',
    attempts: 1,
    error: null,
    queries: ['小熊 辅食机 BFM-045KN', '小熊 辅食机'],
    tokens: { brand: ['小熊', 'bear'], model: ['bfm-045kn'] },
    crop: { query: 'a food processor', boxes: 2, top_score: 0.41, fallback: false },
    collection_id: null,
    created_at: '2026-11-26T00:00:00.000Z',
    updated_at: '2026-11-26T00:03:00.000Z',
    candidates: [
      candidate(),
      candidate({ aweme_id: '7002', rank: 2, score: 1.29, text_tier: 1, image_score: 0.29, matched_tokens: ['小熊'], likes: null, duration_s: null }),
      candidate({ aweme_id: '7003', rank: 3, score: 0.27, text_tier: 0, image_score: null, matched_tokens: [], cover_url: null }),
    ],
    ...over,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  window.location.hash = '';
});

describe('MatchReview polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Fixture covers expire at 01:00; a test that needs the refresh moves the clock itself.
    vi.setSystemTime(new Date('2026-11-27T00:00:00.000Z'));
  });

  it('asks again every 3 s while pending or running and stops once done', async () => {
    vi.mocked(client.getProductMatch)
      .mockResolvedValueOnce(detail({ state: 'pending', candidates: [] }))
      .mockResolvedValueOnce(detail({ state: 'running', attempts: 1, candidates: [] }))
      .mockResolvedValue(detail());
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    expect(client.getProductMatch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('match-state')).toHaveTextContent('Đang chờ worker');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('match-state')).toHaveTextContent('Đang tìm');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(3);
    expect(screen.getAllByTestId('candidate')).toHaveLength(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS * 5);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(3);
  });

  it('stops asking once the page is left', async () => {
    vi.mocked(client.getProductMatch).mockResolvedValue(detail({ state: 'pending', candidates: [] }));
    const { unmount } = render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS * 5);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(1);
  });

  it('fetches fresh cover links shortly before the first one expires, and only then', async () => {
    vi.setSystemTime(new Date('2026-11-27T00:50:00.000Z'));
    // Covers expire at 01:00 (fixture): reload at 00:59.
    vi.mocked(client.getProductMatch).mockResolvedValue(detail());
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000 - COVER_REFRESH_LEAD_MS - 1000);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(2);
  });

  it('keeps the answer of the reload after approving over a slower answer asked before it', async () => {
    vi.setSystemTime(new Date('2026-11-27T00:59:00.000Z'));
    let resolveSlow: (m: MatchDetail) => void = () => {};
    vi.mocked(client.getProductMatch)
      .mockResolvedValueOnce(detail())
      .mockImplementationOnce(() => new Promise<MatchDetail>((r) => (resolveSlow = r)))
      .mockResolvedValue(detail({ candidates: [candidate({ approved_at: '2026-11-27T00:59:00.000Z' })] }));
    vi.mocked(client.approveProductMatch).mockResolvedValue({ collection_id: 'c1', results: [{ aweme_id: '7001', status: 'queued' }] });
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    // The cover refresh fires and hangs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7001' }));
    fireEvent.click(screen.getByRole('button', { name: /đưa vào localization/i }));
    await flush();
    expect(client.getProductMatch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('checkbox', { name: 'Chọn video 7001' })).toBeDisabled();
    await act(async () => {
      resolveSlow(detail());
      await Promise.resolve();
    });
    await flush();
    expect(screen.getAllByTestId('candidate')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'Chọn video 7001' })).toBeDisabled();
  });

  it('does not ask again after a failed request', async () => {
    vi.mocked(client.getProductMatch).mockResolvedValue(detail({ state: 'failed', error: 'douyin: cookie expired (status_code=8)', candidates: [] }));
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS * 3);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(1);
  });

  it('keeps trying through a transient error but not after a 404', async () => {
    vi.mocked(client.getProductMatch)
      .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502 }))
      .mockRejectedValue(Object.assign(new Error(`match ${MATCH_ID} not found`), { status: 404 }));
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 502: Bad Gateway');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 404');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MATCH_POLL_MS * 3);
    });
    expect(client.getProductMatch).toHaveBeenCalledTimes(2);
  });
});

describe('MatchReview candidates', () => {
  beforeEach(() => {
    vi.mocked(client.getProductMatch).mockResolvedValue(detail());
  });

  it('shows the product image beside covers in rank order, each with why it ranks there', async () => {
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    expect(screen.getByRole('img', { name: /ảnh sản phẩm/i })).toHaveAttribute('src', 'https://cf.shopee.vn/file/bear');
    const header = screen.getByTestId('match-context');
    expect(header).toHaveTextContent('小熊 辅食机 BFM-045KN');
    expect(header).toHaveTextContent('bfm-045kn');

    const cards = screen.getAllByTestId('candidate');
    expect(cards.map((c) => within(c).getByTestId('candidate-rank').textContent)).toEqual(['#1', '#2', '#3']);
    const [first, second, third] = cards;
    expect(first).toHaveTextContent('Khớp mẫu');
    expect(first).toHaveTextContent('bfm-045kn');
    expect(first).toHaveTextContent('2.31');
    expect(first).toHaveTextContent('0.311');
    expect(first).toHaveTextContent('0:42');
    expect(first).toHaveTextContent('12.300');
    expect(first).toHaveTextContent('小熊辅食机 BFM-045KN 开箱');
    expect(within(first).getByRole('link', { name: /mở trên douyin/i })).toHaveAttribute('href', 'https://www.douyin.com/video/7001');
    expect(within(first).getByTestId('video-thumb')).toHaveAttribute('src', 'http://api.test/api/dashboard/media/tok1');
    expect(second).toHaveTextContent('Chỉ khớp hãng');
    expect(third).toHaveTextContent('Không khớp chữ');
    expect(third).toHaveTextContent(/ảnh bìa lỗi/i);
    expect(within(third).queryByTestId('video-thumb')).toBeNull();
  });

  it('approves exactly the ticked videos and reports each one, linking to its detail page', async () => {
    vi.mocked(client.approveProductMatch).mockResolvedValue({
      collection_id: 'c1',
      results: [
        { aweme_id: '7001', status: 'queued' },
        { aweme_id: '7003', error: 'Video đã bị xoá trên Douyin', http_status: 502 },
      ],
    });
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    const approve = screen.getByRole('button', { name: /đưa vào localization/i });
    expect(approve).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7001' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7002' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7003' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7002' }));
    expect(approve).toHaveTextContent('Đưa vào localization (2)');
    await userEvent.click(approve);
    await flush();
    expect(client.approveProductMatch).toHaveBeenCalledWith(MATCH_ID, ['7001', '7003']);

    const results = screen.getAllByTestId('approve-result');
    expect(results[0]).toHaveTextContent('queued');
    expect(within(results[0]).getByRole('link', { name: '7001' })).toHaveAttribute('href', '#/video/7001');
    expect(results[1]).toHaveTextContent('HTTP 502: Video đã bị xoá trên Douyin');
    expect(client.getProductMatch).toHaveBeenCalledTimes(2);
  });

  it('shows each card\'s likes on its cover, a dash when Douyin gave none', async () => {
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    const likes = screen.getAllByTestId('candidate-likes').map((l) => l.textContent);
    expect(likes).toEqual(['♥ 12.300', '♥ —', '♥ 12.300']);
  });

  describe('sorting and filtering by likes', () => {
    const viral = () =>
      detail({
        // Out of rank order on purpose: the view must order them itself.
        candidates: [
          candidate({ aweme_id: '7005', rank: 5, likes: 1_200 }),
          candidate({ aweme_id: '7002', rank: 2, likes: null }),
          candidate({ aweme_id: '7004', rank: 4, likes: 1_200 }),
          candidate({ aweme_id: '7001', rank: 1, likes: 3 }),
          candidate({ aweme_id: '7006', rank: 6, likes: 1_000 }),
          candidate({ aweme_id: '7003', rank: 3, likes: 81_000 }),
        ],
      });
    const ranks = () => screen.getAllByTestId('candidate').map((c) => within(c).getByTestId('candidate-rank').textContent);

    beforeEach(() => {
      vi.mocked(client.getProductMatch).mockResolvedValue(viral());
    });

    it('orders by most likes (no count last, ties by rank) and back to the score order', async () => {
      render(<MatchReview matchId={MATCH_ID} />);
      await flush();
      expect(ranks()).toEqual(['#1', '#2', '#3', '#4', '#5', '#6']);
      await userEvent.selectOptions(screen.getByLabelText('Sắp xếp'), 'Nhiều like nhất');
      expect(ranks()).toEqual(['#3', '#4', '#5', '#6', '#1', '#2']);
      await userEvent.selectOptions(screen.getByLabelText('Sắp xếp'), 'Mặc định theo điểm');
      expect(ranks()).toEqual(['#1', '#2', '#3', '#4', '#5', '#6']);
    });

    it('hides videos under the minimum likes (the minimum itself is kept), counting what is shown', async () => {
      render(<MatchReview matchId={MATCH_ID} />);
      await flush();
      const box = screen.getByLabelText('Like tối thiểu');
      await userEvent.type(box, '1000');
      expect(ranks()).toEqual(['#3', '#4', '#5', '#6']);
      expect(screen.getByRole('heading', { name: '4 / 6 ứng viên' })).toBeInTheDocument();
      await userEvent.clear(box);
      expect(ranks()).toHaveLength(6);
      expect(screen.getByRole('heading', { name: '6 ứng viên' })).toBeInTheDocument();
    });

    it('treats a minimum of 0 or below as no filter, so a video without a count still shows', async () => {
      render(<MatchReview matchId={MATCH_ID} />);
      await flush();
      const box = screen.getByLabelText('Like tối thiểu');
      await userEvent.type(box, '0');
      expect(ranks()).toHaveLength(6);
      await userEvent.clear(box);
      await userEvent.type(box, '-5');
      expect(ranks()).toHaveLength(6);
    });

    it('keeps ticks through sort and filter changes and approves exactly the ticked ones', async () => {
      vi.mocked(client.approveProductMatch).mockResolvedValue({ collection_id: 'c1', results: [] });
      render(<MatchReview matchId={MATCH_ID} />);
      await flush();
      await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7001' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7004' }));
      await userEvent.selectOptions(screen.getByLabelText('Sắp xếp'), 'Nhiều like nhất');
      await userEvent.type(screen.getByLabelText('Like tối thiểu'), '1000');
      // 7001 (3 likes) is hidden but still ticked, and the page says so.
      expect(screen.queryByRole('checkbox', { name: 'Chọn video 7001' })).toBeNull();
      expect(screen.getByRole('checkbox', { name: 'Chọn video 7004' })).toBeChecked();
      expect(screen.getByTestId('hidden-ticked')).toHaveTextContent('1 video đã tick đang bị bộ lọc ẩn');
      await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7003' }));
      const approve = screen.getByRole('button', { name: /đưa vào localization/i });
      expect(approve).toHaveTextContent('Đưa vào localization (3)');
      await userEvent.click(approve);
      await flush();
      // Rank order, whatever the view's order.
      expect(client.approveProductMatch).toHaveBeenCalledWith(MATCH_ID, ['7001', '7003', '7004']);
    });
  });

  it('shows an approved video as such and does not offer it again', async () => {
    vi.mocked(client.getProductMatch).mockResolvedValue(
      detail({ candidates: [candidate({ approved_at: '2026-11-26T01:00:00.000Z' })] }),
    );
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    expect(screen.getByRole('checkbox', { name: 'Chọn video 7001' })).toBeDisabled();
    expect(within(screen.getByTestId('candidate')).getByRole('link', { name: /đã duyệt/i })).toHaveAttribute('href', '#/video/7001');
  });

  it('will not send more than the server takes in one approve', async () => {
    vi.mocked(client.getProductMatch).mockResolvedValue(
      detail({ candidates: Array.from({ length: 51 }, (_, i) => candidate({ aweme_id: String(8000 + i), rank: i + 1 })) }),
    );
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect(screen.getByRole('button', { name: /đưa vào localization \(51\)/i })).toBeDisabled();
    expect(screen.getByText(/tối đa 50 video/i)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    expect(screen.getByRole('button', { name: /đưa vào localization \(50\)/i })).toBeEnabled();
  });

  it('shows an approve failure word for word', async () => {
    vi.mocked(client.approveProductMatch).mockRejectedValue(Object.assign(new Error('Yêu cầu đang ở trạng thái running, chưa duyệt được.'), { status: 409 }));
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chọn video 7001' }));
    await userEvent.click(screen.getByRole('button', { name: /đưa vào localization/i }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 409: Yêu cầu đang ở trạng thái running, chưa duyệt được.');
  });

  it('shows a failed request\'s error verbatim and opens a new one with "Ghép lại"', async () => {
    vi.mocked(client.getProductMatch).mockResolvedValue(
      detail({ state: 'failed', error: 'douyin: cookie expired (status_code=8)', candidates: [] }),
    );
    vi.mocked(client.createProductMatch).mockResolvedValue({ ...detail(), id: '11111111-2222-4333-8444-555555555555', state: 'pending' });
    render(<MatchReview matchId={MATCH_ID} />);
    await flush();
    expect(screen.getByTestId('match-error')).toHaveTextContent('douyin: cookie expired (status_code=8)');
    await userEvent.click(screen.getByRole('button', { name: 'Ghép lại' }));
    await flush();
    expect(client.createProductMatch).toHaveBeenCalledWith({
      item_id: '26293993569',
      shop_id: '299293784',
      name: 'Máy xay ăn dặm Bear BFM-045KN',
      price: 649_000,
      image_url: 'https://cf.shopee.vn/file/bear',
      link: 'https://shopee.vn/product/299293784/26293993569',
    });
    expect(window.location.hash).toBe('#/products/match/11111111-2222-4333-8444-555555555555');
  });
});
