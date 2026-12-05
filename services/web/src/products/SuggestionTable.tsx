import { Fragment, useState } from 'react';
import type { ProductMatch, ProductSuggestion } from '../api/types';
import { formatCount, formatPercent, formatVnd, MATCH_STATE_LABELS } from './format';

const NO_DATA = 'chưa đủ dữ liệu';

function growthText(s: ProductSuggestion): string {
  if (s.growth === null) return s.days_tracked === null ? NO_DATA : `${NO_DATA} (${s.days_tracked} ngày)`;
  return formatPercent(s.growth, 0);
}

/** The factors of `score` (services/downloader/src/products/suggestions.ts), so a reader sees why a row ranks there. */
function ScoreParts({ s }: { s: ProductSuggestion }) {
  const { sales_factor, commission_per_order, growth_factor } = s.score_parts;
  return (
    <dl data-testid="score-parts" className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
      <dt className="text-text-muted">Bán 30 ngày: log(1 + {formatCount(s.sold30d)})</dt>
      <dd className="font-mono">{sales_factor.toFixed(2)}</dd>
      <dt className="text-text-muted">× Hoa hồng mỗi đơn: {formatVnd(s.price)} × {formatPercent(s.commission_rate)}</dt>
      <dd className="font-mono">{formatVnd(commission_per_order)}</dd>
      <dt className="text-text-muted">× Hệ số growth (1 + 0,2 × growth, growth giới hạn 0–3)</dt>
      <dd className="font-mono">{growth_factor === null ? `growth ${NO_DATA}: không tính` : growth_factor.toFixed(2)}</dd>
      <dt className="font-medium text-text-secondary">= Điểm</dt>
      <dd className="font-mono font-medium">{formatCount(s.score)}</dd>
    </dl>
  );
}

export interface SuggestionTableProps {
  suggestions: ProductSuggestion[];
  /** The newest match request of each product, by item id. */
  latest: ReadonlyMap<string, ProductMatch>;
  /** The item whose match request is being opened, if any. */
  busyItem: string | null;
  onFind: (s: ProductSuggestion) => void;
}

/** Scored suggestions, best first, one "Tìm video Douyin" per row. */
export function SuggestionTable({ suggestions, latest, busyItem, onFind }: SuggestionTableProps) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[56rem] text-left text-xs">
        <thead className="eyebrow">
          <tr>
            <th className="p-2">Ảnh</th>
            <th className="p-2">Sản phẩm</th>
            <th className="p-2 text-right">Giá</th>
            <th className="p-2 text-right">Bán 30 ngày</th>
            <th className="p-2 text-right">Growth</th>
            <th className="p-2 text-right">Hoa hồng/đơn</th>
            <th className="p-2 text-right">Điểm</th>
            <th className="p-2">Video Douyin</th>
          </tr>
        </thead>
        <tbody>
          {suggestions.map((s) => {
            const last = latest.get(s.item_id);
            const expanded = open === s.item_id;
            return (
              <Fragment key={s.item_id}>
                <tr data-testid="suggestion-row" className="border-t border-border-subtle align-top">
                  <td className="p-2">
                    {s.image_url ? (
                      <img src={s.image_url} alt="" loading="lazy" className="h-14 w-14 rounded bg-surface-layer-2 object-cover" />
                    ) : (
                      <span className="flex h-14 w-14 items-center justify-center rounded bg-surface-layer-2 text-text-muted">—</span>
                    )}
                  </td>
                  <td className="max-w-[22rem] p-2">
                    {s.link ? (
                      <a href={s.link} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
                        {s.name}
                      </a>
                    ) : (
                      <span className="text-sm">{s.name}</span>
                    )}
                    {s.shop_name && <div className="text-text-muted">{s.shop_name}</div>}
                  </td>
                  <td className="p-2 text-right font-mono">{formatVnd(s.price)}</td>
                  <td className="p-2 text-right font-mono">{formatCount(s.sold30d)}</td>
                  <td className="p-2 text-right font-mono">{growthText(s)}</td>
                  <td className="p-2 text-right font-mono">
                    {formatVnd(s.commission_per_order)}
                    <div className="text-text-muted">{formatPercent(s.commission_rate)}</div>
                  </td>
                  <td className="p-2 text-right">
                    <div className="font-mono font-medium">{formatCount(s.score)}</div>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={`score-parts-${s.item_id}`}
                      onClick={() => setOpen(expanded ? null : s.item_id)}
                      className="mt-1 text-[11px] text-text-secondary underline-offset-2 hover:underline"
                    >
                      {expanded ? 'Ẩn' : 'Xem'} thành phần điểm
                    </button>
                  </td>
                  <td className="p-2">
                    <div className="flex flex-col items-start gap-1">
                      <button
                        type="button"
                        disabled={!s.image_url || busyItem !== null}
                        aria-describedby={s.image_url ? undefined : `no-image-${s.item_id}`}
                        onClick={() => onFind(s)}
                        className="btn btn-primary"
                      >
                        {busyItem === s.item_id ? 'Đang mở…' : 'Tìm video Douyin'}
                      </button>
                      {!s.image_url && (
                        <span id={`no-image-${s.item_id}`} className="text-[11px] text-text-muted">
                          Không có ảnh sản phẩm để so với ảnh bìa
                        </span>
                      )}
                      {last && (
                        <a href={`#/products/match/${last.id}`} className="text-[11px] text-text-secondary hover:underline">
                          Lần gần nhất: {MATCH_STATE_LABELS[last.state] ?? last.state}
                        </a>
                      )}
                    </div>
                  </td>
                </tr>
                {expanded && (
                  <tr id={`score-parts-${s.item_id}`} className="bg-surface-layer-2/40">
                    <td />
                    <td colSpan={7} className="p-2">
                      <ScoreParts s={s} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
