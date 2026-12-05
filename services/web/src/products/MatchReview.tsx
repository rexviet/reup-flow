import { useEffect, useState } from 'react';
import { approveProductMatch, createProductMatch, getProductMatch } from '../api/client';
import type { ApproveResult, MatchCandidate, MatchDetail } from '../api/types';
import { Icon } from '../components/Icon';
import { formatDuration } from '../dashboard/format';
import { VideoThumb } from '../dashboard/VideoThumb';
import { errorText, formatCount, formatVnd, MATCH_POLL_MS, MATCH_STATE_LABELS, matchBody } from './format';

/** The caption tiers of the matcher's rank (services/product-match rank.py): they order before the image score. */
const TEXT_TIER_LABELS: Record<number, string> = {
  2: 'Khớp mẫu',
  1: 'Chỉ khớp hãng',
  0: 'Không khớp chữ',
};
const TEXT_TIER_CLASSES: Record<number, string> = {
  2: 'bg-status-success-bg text-status-success-text',
  1: 'bg-status-warning-bg text-status-warning-text',
  0: 'bg-surface-layer-3 text-text-muted',
};

const isOpen = (state: string) => state === 'pending' || state === 'running';
/** The server refuses more in one approve (products.schemas.ts MAX_APPROVE). */
export const MAX_APPROVE = 50;
/** How long before the first cover link expires the page fetches fresh ones. */
export const COVER_REFRESH_LEAD_MS = 60_000;

/** When to reload a finished request so its signed cover links never run out under the reviewer; null when none expire. */
export function coverRefreshDelay(m: MatchDetail, nowMs: number = Date.now()): number | null {
  const expiries = m.candidates
    .map((c) => (c.cover_expires_at ? Date.parse(c.cover_expires_at) : NaN))
    .filter((t) => Number.isFinite(t));
  if (expiries.length === 0) return null;
  return Math.max(Math.min(...expiries) - COVER_REFRESH_LEAD_MS - nowMs, MATCH_POLL_MS);
}

export type CandidateSort = 'score' | 'likes';
const SORT_LABELS: Record<CandidateSort, string> = { score: 'Mặc định theo điểm', likes: 'Nhiều like nhất' };

/**
 * What the reviewer sees of the candidates: those with at least `minLikes` likes (a video Douyin
 * gave no count for is hidden by any minimum), in rank order or most liked first (no count last,
 * equal counts by rank). Only the view changes: ticks and approve go by video id.
 */
export function viewCandidates(candidates: readonly MatchCandidate[], sort: CandidateSort, minLikes: number | null): MatchCandidate[] {
  const shown = candidates.filter((c) => minLikes === null || (c.likes ?? -1) >= minLikes);
  return shown.sort((a, b) => (sort === 'likes' ? (b.likes ?? -1) - (a.likes ?? -1) : 0) || a.rank - b.rank);
}

/** The minimum typed in the filter box; null (no filter) for an empty or unusable value. */
function parseMinLikes(text: string): number | null {
  const n = Number(text);
  return text.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n;
}

function CandidateCard({ c, checked, onToggle }: { c: MatchCandidate; checked: boolean; onToggle: () => void }) {
  const approved = c.approved_at !== null;
  const tier = TEXT_TIER_LABELS[c.text_tier] ?? `Bậc ${c.text_tier}`;
  return (
    <li
      data-testid="candidate"
      className={`flex flex-col gap-2 rounded-lg bg-surface-layer-2 p-2 ring-1 ring-inset ${checked ? 'ring-primary' : 'ring-transparent'}`}
    >
      <label className="relative block cursor-pointer">
        <VideoThumb
          urls={[c.cover_url ?? undefined]}
          className="aspect-[3/4] w-full rounded bg-surface-layer-3 object-cover"
          placeholder={
            <span className="flex aspect-[3/4] w-full items-center justify-center rounded bg-surface-layer-3 text-xs text-text-muted">
              Không có ảnh bìa
            </span>
          }
        />
        <span data-testid="candidate-rank" className="absolute left-1 top-1 rounded bg-surface/80 px-1.5 font-mono text-xs">
          #{c.rank}
        </span>
        <span
          data-testid="candidate-likes"
          title="Lượt like trên Douyin"
          className="absolute bottom-1 left-1 rounded bg-surface/80 px-1.5 py-0.5 font-mono text-sm font-semibold"
        >
          ♥ {formatCount(c.likes)}
        </span>
        <input
          type="checkbox"
          aria-label={`Chọn video ${c.aweme_id}`}
          checked={checked}
          disabled={approved}
          onChange={onToggle}
          className="absolute right-1 top-1 h-5 w-5"
        />
      </label>
      <div className="flex flex-wrap items-center gap-1 text-[11px]">
        <span className={`rounded px-1.5 py-0.5 font-medium ${TEXT_TIER_CLASSES[c.text_tier] ?? TEXT_TIER_CLASSES[0]}`}>{tier}</span>
        {c.matched_tokens.map((t) => (
          <span key={t} className="rounded bg-surface-layer-3 px-1.5 py-0.5 font-mono">
            {t}
          </span>
        ))}
      </div>
      <dl className="grid grid-cols-2 gap-x-2 font-mono text-[11px]">
        <dt className="text-text-muted">Điểm</dt>
        <dd className="text-right">{c.score.toFixed(2)}</dd>
        <dt className="text-text-muted">Ảnh (SigLIP)</dt>
        <dd className="text-right">{c.image_score === null ? 'ảnh bìa lỗi' : c.image_score.toFixed(3)}</dd>
        <dt className="text-text-muted">Độ dài</dt>
        <dd className="text-right">{c.duration_s === null ? '—' : formatDuration(c.duration_s * 1000)}</dd>
      </dl>
      <p className="line-clamp-3 text-xs text-text-secondary" title={c.desc}>
        {c.desc || '(không có mô tả)'}
      </p>
      <p className="truncate text-[11px] text-text-muted">
        {c.author} · tìm bằng “{c.query}”
      </p>
      <div className="mt-auto flex flex-wrap items-center gap-2 text-xs">
        <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
          <Icon name="external" size={14} />
          Mở trên Douyin
        </a>
        {approved && (
          <a href={`#/video/${c.aweme_id}`} className="text-status-success-text hover:underline">
            Đã duyệt
          </a>
        )}
      </div>
    </li>
  );
}

/**
 * The review of one Douyin match request: asks again every 3 s until it is done or failed, then
 * shows the product beside the ranked covers so a person ticks the right videos and approves them.
 */
export function MatchReview({ matchId }: { matchId: string }) {
  const [match, setMatch] = useState<MatchDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [approving, setApproving] = useState(false);
  const [approveResult, setApproveResult] = useState<ApproveResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [sort, setSort] = useState<CandidateSort>('score');
  const [minLikesText, setMinLikesText] = useState('');

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const m = await getProductMatch(matchId);
        if (cancelled) return;
        setMatch(m);
        setLoadError(null);
        if (isOpen(m.state)) {
          timer = setTimeout(() => void load(), MATCH_POLL_MS);
        } else if (m.state === 'done') {
          // Covers load lazily as the reviewer scrolls; an expired link would read as "no cover".
          const delay = coverRefreshDelay(m);
          if (delay !== null) timer = setTimeout(() => void load(), delay);
        }
      } catch (err) {
        if (cancelled) return;
        setLoadError(errorText(err));
        // A request that does not exist will not appear later; anything else may be a blip.
        if ((err as { status?: unknown }).status !== 404) timer = setTimeout(() => void load(), MATCH_POLL_MS);
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [matchId, reload]);

  const toggle = (awemeId: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(awemeId)) next.delete(awemeId);
      else next.add(awemeId);
      return next;
    });

  const approve = async () => {
    if (!match) return;
    // Every ticked video, hidden by the filter or not, in rank order whatever order the view shows.
    const ids = viewCandidates(match.candidates, 'score', null)
      .filter((c) => selected.has(c.aweme_id))
      .map((c) => c.aweme_id);
    setApproving(true);
    setActionError(null);
    try {
      setApproveResult(await approveProductMatch(matchId, ids));
      setSelected(new Set());
      setReload((n) => n + 1);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setApproving(false);
    }
  };

  const retryBody = match ? matchBody({ item_id: match.item_id, shop_id: match.shop_id, ...match.product }) : null;
  const retry = async () => {
    const body = retryBody;
    if (!body) return;
    setRetrying(true);
    setActionError(null);
    try {
      const next = await createProductMatch(body);
      window.location.hash = `#/products/match/${next.id}`;
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setRetrying(false);
    }
  };

  if (!match) {
    return (
      <section className="card flex flex-col gap-2">
        <h2 className="card-title">Duyệt video Douyin</h2>
        {loadError ? (
          <p role="alert" className="text-xs text-status-error-text">
            {loadError}
          </p>
        ) : (
          <p className="text-xs text-text-muted">Đang tải…</p>
        )}
      </section>
    );
  }

  const p = match.product;
  const total = match.candidates.length;
  const candidates = viewCandidates(match.candidates, sort, parseMinLikes(minLikesText));
  const shownIds = new Set(candidates.map((c) => c.aweme_id));
  const hiddenTicked = [...selected].filter((id) => !shownIds.has(id)).length;

  return (
    <div className="flex flex-col gap-4">
      <section aria-labelledby="match-title" className="card flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="match-title" className="card-title">
            Duyệt video Douyin
          </h2>
          <a href="#/products" className="text-xs text-text-secondary hover:underline">
            ← Sản phẩm
          </a>
        </div>
        <div className="flex flex-wrap items-start gap-4">
          {p.image_url && <img src={p.image_url} alt="Ảnh sản phẩm" className="h-40 w-40 rounded-lg bg-surface-layer-2 object-cover" />}
          <div data-testid="match-context" className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
            {p.link ? (
              <a href={p.link} target="_blank" rel="noreferrer" className="text-sm text-primary hover:underline">
                {p.name ?? match.item_id}
              </a>
            ) : (
              <span className="text-sm text-text-primary">{p.name ?? match.item_id}</span>
            )}
            {typeof p.price === 'number' && <span className="font-mono">{formatVnd(p.price)}</span>}
            <span data-testid="match-state" aria-live="polite" className="font-medium">
              {MATCH_STATE_LABELS[match.state] ?? match.state}
              {isOpen(match.state) && ` (lần ${Math.max(match.attempts, 1)}, tự tải lại mỗi ${MATCH_POLL_MS / 1000}s)`}
            </span>
            {match.queries && match.queries.length > 0 && (
              <span>
                <span className="text-text-muted">Từ khoá đã tìm: </span>
                {match.queries.join(' · ')}
              </span>
            )}
            {match.tokens && (
              <span>
                <span className="text-text-muted">Token mẫu: </span>
                <span className="font-mono">{match.tokens.model.join(', ') || '—'}</span>
                <span className="text-text-muted"> · token hãng: </span>
                <span className="font-mono">{match.tokens.brand.join(', ') || '—'}</span>
              </span>
            )}
            {match.crop && (
              <span className="text-text-muted">
                So ảnh bìa với{' '}
                {match.crop.fallback ? 'ảnh sản phẩm gốc (không cắt được)' : `${match.crop.boxes} vùng cắt “${match.crop.query ?? ''}”`}
              </span>
            )}
            {match.state === 'done' && (
              <p className="text-text-muted">
                Xếp theo bậc chữ trên mô tả trước (khớp mẫu, rồi chỉ khớp hãng, rồi không khớp), sau đó theo độ giống của ảnh bìa
                với ảnh sản phẩm. Điểm cao chưa chắc là đúng sản phẩm: nhìn ảnh bìa trước khi tick.
              </p>
            )}
          </div>
        </div>
        {loadError && (
          <p role="alert" className="text-xs text-status-error-text">
            {loadError}
          </p>
        )}
        {match.state === 'failed' && (
          <div className="flex flex-wrap items-center gap-2">
            <pre data-testid="match-error" className="min-w-0 flex-1 whitespace-pre-wrap rounded bg-status-error-bg p-2 text-xs text-status-error-text">
              {match.error ?? '(không có thông báo lỗi)'}
            </pre>
            <button type="button" disabled={retrying || retryBody === null} onClick={() => void retry()} className="btn btn-neutral">
              Ghép lại
            </button>
            {retryBody === null && <span className="text-xs text-text-muted">Yêu cầu này thiếu tên hoặc ảnh sản phẩm; tìm lại từ trang Sản phẩm.</span>}
          </div>
        )}
        {actionError && (
          <p role="alert" className="text-xs text-status-error-text">
            {actionError}
          </p>
        )}
      </section>

      {match.state === 'done' && (
        <section aria-labelledby="candidates-title" className="card flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="candidates-title" className="card-title">
              {candidates.length === total ? `${total} ứng viên` : `${candidates.length} / ${total} ứng viên`}
            </h3>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="flex items-center gap-1">
                <span className="text-text-muted">Sắp xếp</span>
                <select value={sort} onChange={(e) => setSort(e.target.value as CandidateSort)} className="field w-auto">
                  {(Object.keys(SORT_LABELS) as CandidateSort[]).map((k) => (
                    <option key={k} value={k}>
                      {SORT_LABELS[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-text-muted">Like tối thiểu</span>
                <input
                  type="number"
                  min={0}
                  step={100}
                  inputMode="numeric"
                  placeholder="0"
                  value={minLikesText}
                  onChange={(e) => setMinLikesText(e.target.value)}
                  className="field w-28 font-mono"
                />
              </label>
            </div>
            <button
              type="button"
              disabled={selected.size === 0 || selected.size > MAX_APPROVE || approving}
              onClick={() => void approve()}
              className="btn btn-primary"
            >
              {approving ? 'Đang đưa vào…' : `Đưa vào localization (${selected.size})`}
            </button>
          </div>
          {hiddenTicked > 0 && (
            <p data-testid="hidden-ticked" className="text-xs text-status-warning-text">
              {hiddenTicked} video đã tick đang bị bộ lọc ẩn; vẫn được đưa vào khi duyệt.
            </p>
          )}
          {selected.size > MAX_APPROVE && (
            <p className="text-xs text-status-warning-text">Mỗi lần duyệt tối đa {MAX_APPROVE} video; bỏ bớt {selected.size - MAX_APPROVE}.</p>
          )}
          {approveResult && (
            <ul className="flex flex-col gap-1 text-xs">
              {approveResult.results.map((r) => (
                <li key={r.aweme_id} data-testid="approve-result" className={r.error ? 'text-status-error-text' : 'text-status-success-text'}>
                  <a href={`#/video/${r.aweme_id}`} className="font-mono underline">
                    {r.aweme_id}
                  </a>
                  {': '}
                  {r.error ? `HTTP ${r.http_status ?? '?'}: ${r.error}` : r.status}
                </li>
              ))}
            </ul>
          )}
          {candidates.length === 0 ? (
            <p className="text-xs text-text-muted">
              {total === 0 ? 'Không tìm được video nào cho sản phẩm này.' : 'Không video nào đủ số like tối thiểu.'}
            </p>
          ) : (
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6">
              {candidates.map((c) => (
                <CandidateCard key={c.aweme_id} c={c} checked={selected.has(c.aweme_id)} onToggle={() => toggle(c.aweme_id)} />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
