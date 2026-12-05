import { useEffect, useState, type FormEvent } from 'react';
import { createProductMatch, getProductSuggestions, listProductMatches, lookupProduct } from '../api/client';
import type { CreateMatchBody, MarketSummary, ProductInfo, ProductMatch, SuggestionsQuery, SuggestionsResponse } from '../api/types';
import { errorText, formatCount, formatPercent, formatVnd, matchBody } from './format';
import { SuggestionTable } from './SuggestionTable';

/** A whole number of đồng, or undefined for a blank field (the server keeps its own default). */
function priceParam(raw: string): number | undefined {
  const text = raw.trim();
  return text === '' ? undefined : Number(text);
}

/** Newest request per product; the list comes newest first. */
function latestByItem(items: ProductMatch[]): Map<string, ProductMatch> {
  const out = new Map<string, ProductMatch>();
  for (const m of items) if (!out.has(m.item_id)) out.set(m.item_id, m);
  return out;
}

function MarketBlock({ market, shown }: { market: MarketSummary; shown: number }) {
  const cells: Array<[string, string]> = [
    ['Sản phẩm', formatCount(market.total_products)],
    ['Shop', formatCount(market.total_shops)],
    ['HHI', market.hhi === null ? '—' : market.hhi.toFixed(3)],
    ['Blue ocean', market.blue_ocean_score === null ? '—' : market.blue_ocean_score.toFixed(0)],
    ['Coverage 30 ngày', formatPercent(market.coverage)],
    ['Gợi ý sau lọc', String(shown)],
  ];
  return (
    <div data-testid="market-summary" className="flex flex-col gap-2">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {cells.map(([label, value]) => (
          <div key={label} className="rounded bg-surface-layer-2 p-2">
            <dt className="eyebrow">{label}</dt>
            <dd className="font-mono text-sm text-text-primary">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-text-muted">
        Số liệu chỉ là phần addlivetag đã thu thập về ngách này, không phải toàn bộ Shopee. Đã bỏ sản phẩm rẻ hơn mức giá
        sàn và sản phẩm không chứa đủ các từ của từ khoá.
      </p>
    </div>
  );
}

function LookupCard({
  product,
  busy,
  error,
  onFind,
}: {
  product: ProductInfo;
  busy: boolean;
  error: string | null;
  onFind: (body: CreateMatchBody) => void;
}) {
  const body = matchBody(product);
  const missing = body === null ? (product.image_url ? 'Thiếu tên sản phẩm' : 'Không có ảnh sản phẩm để so với ảnh bìa') : null;
  return (
    <div data-testid="lookup-card" className="flex flex-wrap items-start gap-3 rounded bg-surface-layer-2 p-3">
      {product.image_url && <img src={product.image_url} alt="" className="h-24 w-24 rounded object-cover" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
        {product.link ? (
          <a href={product.link} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
            {product.name}
          </a>
        ) : (
          <span className="text-sm text-text-primary">{product.name}</span>
        )}
        {product.category && <span className="text-text-muted">{product.category}</span>}
        <span className="font-mono">
          {formatVnd(product.price)} · đã bán {formatCount(product.sales)} · hoa hồng {formatVnd(product.commission)} (
          {formatPercent(product.commission_rate)})
        </span>
      </div>
      <button
        type="button"
        disabled={body === null || busy}
        aria-describedby={missing ? 'lookup-missing' : undefined}
        onClick={() => body && onFind(body)}
        className="btn btn-primary"
      >
        {busy ? 'Đang mở…' : 'Tìm video Douyin'}
      </button>
      {missing && (
        <p id="lookup-missing" className="w-full text-xs text-text-muted">
          {missing}
        </p>
      )}
      {error && (
        <p role="alert" className="w-full text-xs text-status-error-text">
          {error}
        </p>
      )}
    </div>
  );
}

/** Product suggestions of a niche (addlivetag), a Shopee link lookup, and the way into a Douyin match. */
export function ProductsPage() {
  const [q, setQ] = useState('');
  const [priceMin, setPriceMin] = useState('');
  const [priceMax, setPriceMax] = useState('');
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<SuggestionsResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [latest, setLatest] = useState<Map<string, ProductMatch>>(() => new Map());
  const [latestError, setLatestError] = useState<string | null>(null);

  const [url, setUrl] = useState('');
  const [looking, setLooking] = useState(false);
  const [product, setProduct] = useState<ProductInfo | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);

  const [busyItem, setBusyItem] = useState<string | null>(null);
  /** The failed "Tìm video Douyin", shown beside the section it was clicked in. */
  const [findError, setFindError] = useState<{ from: 'table' | 'lookup'; text: string } | null>(null);

  const loadLatest = async () => {
    try {
      setLatest(latestByItem((await listProductMatches()).items));
      setLatestError(null);
    } catch (err) {
      setLatestError(errorText(err));
    }
  };

  useEffect(() => {
    void loadLatest();
  }, []);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const query: SuggestionsQuery = { q: q.trim() };
    const min = priceParam(priceMin);
    const max = priceParam(priceMax);
    if (min !== undefined) query.price_min = min;
    if (max !== undefined) query.price_max = max;
    setSearching(true);
    setSearchError(null);
    try {
      setResult(await getProductSuggestions(query));
      void loadLatest();
    } catch (err) {
      // An empty table would read as "no product"; the failure is shown instead.
      setResult(null);
      setSearchError(errorText(err));
    } finally {
      setSearching(false);
    }
  };

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    setLooking(true);
    setLookupError(null);
    setProduct(null);
    try {
      setProduct(await lookupProduct(url.trim()));
    } catch (err) {
      setLookupError(errorText(err));
    } finally {
      setLooking(false);
    }
  };

  const find = async (body: CreateMatchBody, from: 'table' | 'lookup') => {
    setBusyItem(body.item_id);
    setFindError(null);
    try {
      const m = await createProductMatch(body);
      window.location.hash = `#/products/match/${m.id}`;
    } catch (err) {
      setFindError({ from, text: errorText(err) });
    } finally {
      setBusyItem(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <section aria-labelledby="suggestions-title" className="card flex flex-col gap-3">
        <h2 id="suggestions-title" className="card-title">
          Gợi ý sản phẩm
        </h2>
        <form onSubmit={search} className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[14rem] flex-1 flex-col gap-1 text-xs text-text-secondary">
            Từ khoá ngách
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="máy xay ăn dặm" className="field" />
          </label>
          <label className="flex w-36 flex-col gap-1 text-xs text-text-secondary">
            Giá từ (đ)
            <input type="number" min={0} value={priceMin} onChange={(e) => setPriceMin(e.target.value)} placeholder="100000" className="field" />
          </label>
          <label className="flex w-36 flex-col gap-1 text-xs text-text-secondary">
            Giá đến (đ)
            <input type="number" min={0} value={priceMax} onChange={(e) => setPriceMax(e.target.value)} className="field" />
          </label>
          <button type="submit" disabled={searching || q.trim() === ''} className="btn btn-primary">
            {searching ? 'Đang tìm…' : 'Tìm gợi ý'}
          </button>
        </form>
        {searchError && (
          <p role="alert" className="text-xs text-status-error-text">
            {searchError}
          </p>
        )}
        {findError?.from === 'table' && (
          <p role="alert" className="text-xs text-status-error-text">
            {findError.text}
          </p>
        )}
        {latestError && <p className="text-xs text-status-warning-text">Không tải được trạng thái các lần ghép: {latestError}</p>}
        {result && (
          <>
            <MarketBlock market={result.market} shown={result.suggestions.length} />
            {result.suggestions.length === 0 ? (
              <p className="text-xs text-text-muted">Không có sản phẩm nào qua được bộ lọc. Thử từ khoá ngắn hơn hoặc hạ giá sàn.</p>
            ) : (
              <SuggestionTable
                suggestions={result.suggestions}
                latest={latest}
                busyItem={busyItem}
                onFind={(s) => {
                  const body = matchBody(s);
                  if (body) void find(body, 'table');
                }}
              />
            )}
          </>
        )}
      </section>

      <section aria-labelledby="lookup-title" className="card flex flex-col gap-3">
        <h2 id="lookup-title" className="card-title">
          Tra cứu link Shopee
        </h2>
        <form onSubmit={lookup} className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs text-text-secondary">
            Link Shopee
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://shopee.vn/product/…" className="field" />
          </label>
          <button type="submit" disabled={looking || url.trim() === ''} className="btn btn-neutral">
            {looking ? 'Đang tra…' : 'Tra cứu'}
          </button>
        </form>
        {lookupError && (
          <p role="alert" className="text-xs text-status-error-text">
            {lookupError}
          </p>
        )}
        {product && (
          <LookupCard
            product={product}
            busy={busyItem !== null}
            error={findError?.from === 'lookup' ? findError.text : null}
            onFind={(body) => void find(body, 'lookup')}
          />
        )}
      </section>
    </div>
  );
}
