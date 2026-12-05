import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../api/client';
import type { ProductMatch, ProductSuggestion, SuggestionsResponse } from '../api/types';
import { ProductsPage } from './ProductsPage';

vi.mock('../api/client');

const MATCH_ID = '0b6f1a52-6c1e-4d5e-9a7b-3c2d1e0f9a8b';

function suggestion(over: Partial<ProductSuggestion> = {}): ProductSuggestion {
  return {
    item_id: '26293993569',
    shop_id: '299293784',
    name: 'Máy xay ăn dặm Bear BFM-045KN',
    shop_name: 'Bear Official',
    image_url: 'https://cf.shopee.vn/file/bear',
    link: 'https://shopee.vn/product/299293784/26293993569',
    cat_id: 1,
    rating: 4.9,
    price: 649_000,
    sold30d: 1_234,
    growth: 0.5,
    days_tracked: 30,
    commission_rate: 0.08,
    commission_per_order: 51_920,
    score: 370_000,
    score_parts: { sales_factor: 7.12, commission_per_order: 51_920, growth_factor: 1.1 },
    ...over,
  };
}

function response(suggestions: ProductSuggestion[]): SuggestionsResponse {
  return {
    market: { total_products: 412, total_shops: 97, hhi: 0.031, blue_ocean_score: 62, coverage: 0.45 },
    suggestions,
  };
}

function match(over: Partial<ProductMatch> = {}): ProductMatch {
  return {
    id: MATCH_ID,
    item_id: '26293993569',
    shop_id: '299293784',
    product: { name: 'Máy xay', image_url: 'https://cf.shopee.vn/file/bear' },
    state: 'done',
    attempts: 1,
    error: null,
    queries: null,
    tokens: null,
    crop: null,
    collection_id: null,
    created_at: '2026-11-26T00:00:00.000Z',
    updated_at: '2026-11-26T00:00:00.000Z',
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

async function search(q = 'máy xay ăn dặm') {
  await userEvent.type(screen.getByLabelText('Từ khoá ngách'), q);
  await userEvent.click(screen.getByRole('button', { name: 'Tìm gợi ý' }));
  await flush();
}

beforeEach(() => {
  vi.mocked(client.listProductMatches).mockResolvedValue({ items: [] });
  vi.mocked(client.getProductSuggestions).mockResolvedValue(response([suggestion()]));
  vi.mocked(client.createProductMatch).mockResolvedValue(match({ state: 'pending' }));
});

afterEach(() => {
  vi.resetAllMocks();
  window.location.hash = '';
});

describe('ProductsPage suggestions', () => {
  it('asks with the niche and price range, then shows the niche summary and scored rows', async () => {
    render(<ProductsPage />);
    await userEvent.type(screen.getByLabelText('Giá từ (đ)'), '150000');
    await userEvent.type(screen.getByLabelText('Giá đến (đ)'), '900000');
    await search();
    expect(client.getProductSuggestions).toHaveBeenCalledWith({ q: 'máy xay ăn dặm', price_min: 150000, price_max: 900000 });

    const summary = screen.getByTestId('market-summary');
    expect(summary).toHaveTextContent('412');
    expect(summary).toHaveTextContent('97');
    expect(summary).toHaveTextContent('45.0%');
    expect(summary).toHaveTextContent(/chỉ là phần addlivetag đã thu thập/i);

    const [row] = screen.getAllByTestId('suggestion-row');
    expect(within(row).getByRole('link', { name: 'Máy xay ăn dặm Bear BFM-045KN' })).toHaveAttribute(
      'href',
      'https://shopee.vn/product/299293784/26293993569',
    );
    expect(row).toHaveTextContent('649.000đ');
    expect(row).toHaveTextContent('1.234');
    expect(row).toHaveTextContent('51.920đ');
    expect(row).toHaveTextContent('370.000');
  });

  it('leaves a blank price out so the server keeps its own floor', async () => {
    render(<ProductsPage />);
    await search('nồi chiên');
    expect(client.getProductSuggestions).toHaveBeenCalledWith({ q: 'nồi chiên' });
  });

  it('says "chưa đủ dữ liệu" where growth is not trusted, and the score parts on demand', async () => {
    vi.mocked(client.getProductSuggestions).mockResolvedValue(
      response([suggestion({ growth: null, days_tracked: 2, score_parts: { sales_factor: 7.12, commission_per_order: 51_920, growth_factor: null } })]),
    );
    render(<ProductsPage />);
    await search();
    const [row] = screen.getAllByTestId('suggestion-row');
    expect(row).toHaveTextContent('chưa đủ dữ liệu');
    expect(screen.queryByTestId('score-parts')).toBeNull();
    await userEvent.click(within(row).getByRole('button', { name: /thành phần điểm/i }));
    const parts = screen.getByTestId('score-parts');
    expect(parts).toHaveTextContent('7.12');
    expect(parts).toHaveTextContent('51.920đ');
    expect(parts).toHaveTextContent(/growth.*chưa đủ dữ liệu/i);
  });

  it('shows an addlivetag failure word for word instead of an empty table', async () => {
    vi.mocked(client.getProductSuggestions).mockRejectedValue(
      Object.assign(new Error('addlivetag: Rate limit exceeded (daily quota)'), { status: 429 }),
    );
    render(<ProductsPage />);
    await search();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 429: addlivetag: Rate limit exceeded (daily quota)');
    expect(screen.queryByTestId('suggestion-row')).toBeNull();
    expect(screen.queryByText(/không có sản phẩm/i)).toBeNull();
  });

  it('drops the previous table when a later search fails', async () => {
    render(<ProductsPage />);
    await search();
    expect(screen.getAllByTestId('suggestion-row')).toHaveLength(1);
    vi.mocked(client.getProductSuggestions).mockRejectedValue(Object.assign(new Error('addlivetag: Invalid API key'), { status: 502 }));
    await userEvent.click(screen.getByRole('button', { name: 'Tìm gợi ý' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 502: addlivetag: Invalid API key');
    expect(screen.queryByTestId('suggestion-row')).toBeNull();
    expect(screen.queryByTestId('market-summary')).toBeNull();
  });

  it('says so when the niche has no product left after filtering', async () => {
    vi.mocked(client.getProductSuggestions).mockResolvedValue(response([]));
    render(<ProductsPage />);
    await search();
    expect(screen.getByText(/không có sản phẩm/i)).toBeInTheDocument();
  });

  it('shows the latest match of a product that already has one, linking to its review', async () => {
    vi.mocked(client.listProductMatches).mockResolvedValue({
      items: [match({ state: 'running' }), match({ id: 'older', state: 'failed' })],
    });
    render(<ProductsPage />);
    await search();
    const [row] = screen.getAllByTestId('suggestion-row');
    const link = within(row).getByRole('link', { name: /đang tìm/i });
    expect(link).toHaveAttribute('href', `#/products/match/${MATCH_ID}`);
  });

  it('opens a match request for the row and goes to its review page', async () => {
    render(<ProductsPage />);
    await search();
    await userEvent.click(within(screen.getAllByTestId('suggestion-row')[0]).getByRole('button', { name: 'Tìm video Douyin' }));
    await flush();
    expect(client.createProductMatch).toHaveBeenCalledWith({
      item_id: '26293993569',
      shop_id: '299293784',
      name: 'Máy xay ăn dặm Bear BFM-045KN',
      price: 649_000,
      image_url: 'https://cf.shopee.vn/file/bear',
      link: 'https://shopee.vn/product/299293784/26293993569',
    });
    expect(window.location.hash).toBe(`#/products/match/${MATCH_ID}`);
  });

  it('leaves out a product link the API would refuse (not https)', async () => {
    vi.mocked(client.getProductSuggestions).mockResolvedValue(response([suggestion({ link: 'http://shopee.vn/x', shop_id: null })]));
    render(<ProductsPage />);
    await search();
    await userEvent.click(within(screen.getAllByTestId('suggestion-row')[0]).getByRole('button', { name: 'Tìm video Douyin' }));
    await flush();
    expect(vi.mocked(client.createProductMatch).mock.calls[0][0]).toEqual({
      item_id: '26293993569',
      name: 'Máy xay ăn dặm Bear BFM-045KN',
      price: 649_000,
      image_url: 'https://cf.shopee.vn/file/bear',
    });
  });

  it('cannot search Douyin for a product without an image', async () => {
    vi.mocked(client.getProductSuggestions).mockResolvedValue(response([suggestion({ image_url: null })]));
    render(<ProductsPage />);
    await search();
    expect(within(screen.getAllByTestId('suggestion-row')[0]).getByRole('button', { name: 'Tìm video Douyin' })).toBeDisabled();
  });
});

describe('ProductsPage lookup', () => {
  it('looks a Shopee link up, shows the product, and searches Douyin for it', async () => {
    vi.mocked(client.lookupProduct).mockResolvedValue({
      item_id: '26293993569',
      shop_id: '299293784',
      name: 'Máy xay Bear',
      category: 'Mẹ & Bé > Máy xay',
      price: null,
      image_url: 'https://cf.shopee.vn/file/bear',
      link: null,
      sales: 9000,
      rating: 4.9,
      commission: 40_000,
      commission_rate: 0.06,
    });
    render(<ProductsPage />);
    await userEvent.type(screen.getByLabelText('Link Shopee'), 'https://s.shopee.vn/abc');
    await userEvent.click(screen.getByRole('button', { name: 'Tra cứu' }));
    await flush();
    expect(client.lookupProduct).toHaveBeenCalledWith('https://s.shopee.vn/abc');
    const card = screen.getByTestId('lookup-card');
    expect(card).toHaveTextContent('Máy xay Bear');
    expect(card).toHaveTextContent('Mẹ & Bé > Máy xay');
    await userEvent.click(within(card).getByRole('button', { name: 'Tìm video Douyin' }));
    await flush();
    expect(client.createProductMatch).toHaveBeenCalledWith({
      item_id: '26293993569',
      shop_id: '299293784',
      name: 'Máy xay Bear',
      category: 'Mẹ & Bé > Máy xay',
      image_url: 'https://cf.shopee.vn/file/bear',
    });
    expect(window.location.hash).toBe(`#/products/match/${MATCH_ID}`);
  });

  it('shows a failed match request on the lookup card it was clicked from', async () => {
    vi.mocked(client.lookupProduct).mockResolvedValue({
      item_id: '1', shop_id: null, name: 'Máy', category: null, price: 1, image_url: 'https://cf.shopee.vn/file/x',
      link: null, sales: null, rating: null, commission: null, commission_rate: null,
    });
    vi.mocked(client.createProductMatch).mockRejectedValue(Object.assign(new Error('image_url: must be a Shopee image URL'), { status: 400 }));
    render(<ProductsPage />);
    await userEvent.type(screen.getByLabelText('Link Shopee'), 'https://shopee.vn/product/2/1');
    await userEvent.click(screen.getByRole('button', { name: 'Tra cứu' }));
    await flush();
    await userEvent.click(within(screen.getByTestId('lookup-card')).getByRole('button', { name: 'Tìm video Douyin' }));
    await flush();
    expect(within(screen.getByTestId('lookup-card')).getByRole('alert')).toHaveTextContent('HTTP 400: image_url: must be a Shopee image URL');
    expect(window.location.hash).toBe('');
  });

  it('shows a lookup failure word for word', async () => {
    vi.mocked(client.lookupProduct).mockRejectedValue(Object.assign(new Error('url: not a Shopee product link'), { status: 400 }));
    render(<ProductsPage />);
    await userEvent.type(screen.getByLabelText('Link Shopee'), 'https://example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Tra cứu' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 400: url: not a Shopee product link');
    expect(screen.queryByTestId('lookup-card')).toBeNull();
  });
});
