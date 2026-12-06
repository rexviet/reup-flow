import { createContext, useContext, type ReactNode } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { OutfitJob, OutfitJobState, OutfitNode, OutfitProject, OutfitTransition } from '../api/types';
import { Icon } from '../components/Icon';
import { withDownload } from '../dashboard/format';
import { VideoPlayer } from '../dashboard/VideoPlayer';
import {
  durationOf,
  formatElapsed,
  frameSourceVideo,
  inputEdges,
  isInputType,
  isOpen,
  isRunnableType,
  isStaleVariant,
  JOB_STATE_LABELS,
  jobsOf,
  mediaKey,
  missingInputs,
  modeOf,
  needsFreshCookies,
  nodeById,
  SLOT_LABELS,
  SLOT_RULES,
} from './graph';

/** What a node card can ask the canvas to do; each one confirms first when it would reset work. */
export interface OutfitNodeActions {
  run: (node: OutfitNode) => void;
  accept: (job: OutfitJob) => void;
  cancel: (job: OutfitJob) => void;
  openPrompt: (node: OutfitNode) => void;
  setTransition: (node: OutfitNode, transition: OutfitTransition) => void;
  moveClip: (node: OutfitNode, index: number, delta: -1 | 1) => void;
  openCut: (node: OutfitNode) => void;
  setCut: (node: OutfitNode, seconds: number | null) => void;
  remove: (node: OutfitNode) => void;
  /** Several at once (a multi-select Delete) under one confirm. */
  disconnect: (edgeIds: string[]) => void;
}

export interface OutfitCanvasState {
  project: OutfitProject;
  media: Readonly<Record<string, string>>;
  busy: boolean;
  names: ReadonlyMap<string, string>;
  /** "Bước N" of each work node (graph.ts `stepNumbers`). */
  steps: ReadonlyMap<string, number>;
  actions: OutfitNodeActions;
}

/** React Flow renders node components itself, so the graph and the actions reach them this way. */
export const OutfitCanvasContext = createContext<OutfitCanvasState | null>(null);

const jobUrl = (media: Readonly<Record<string, string>>, id: string | null | undefined) =>
  id ? media[mediaKey({ kind: 'outfit_job', id })] : undefined;

const COOKIE_FIX = 'import cookies mới (node scripts/muse2api-import-cookies.mjs <file> --replace <account-id>) rồi bấm Chạy lại.';

/** A failed job's own words from the provider, with the fix for a dead muse.ai session. */
export function JobError({ error }: { error: string | null }) {
  return (
    <div role="alert" className="flex flex-col gap-0.5 text-[10px] text-status-error-text">
      {/* Clamped to keep the card short; the whole text is the tooltip. */}
      <p className="line-clamp-2 break-words" title={error ?? undefined}>
        {error ?? 'Lỗi không rõ.'}
      </p>
      {needsFreshCookies(error) && (
        <p data-testid="cookie-hint" className="line-clamp-2 text-status-warning-text" title={COOKIE_FIX}>
          Phiên muse.ai đã hết hạn: {COOKIE_FIX}
        </p>
      )}
    </div>
  );
}

/** The state line of a job: a spinner and the time since it was queued while open. */
export function JobState({ job }: { job: OutfitJob }) {
  return (
    <span data-testid="job-state" className="inline-flex items-center gap-1 text-[11px] text-text-muted">
      {isOpen(job.state) && <Icon name="spinner" size={12} className="animate-spin" />}
      {JOB_STATE_LABELS[job.state]}
      {isOpen(job.state) && <span className="font-mono">{formatElapsed(job.created_at)}</span>}
      {job.attempts > 1 && <span>· lần {job.attempts}</span>}
    </span>
  );
}

/** A picture at a fixed height, so cards stay short enough for the seeded layout. */
function Thumb({ url, label, height = 'h-20' }: { url: string | undefined; label: string; height?: string }) {
  return url ? (
    <img src={url} alt={label} className={`${height} w-full rounded bg-surface-layer-3 object-contain`} />
  ) : (
    <span className={`${height} flex w-full items-center justify-center rounded bg-surface-layer-3 p-1 text-center text-[10px] text-text-muted`}>
      {label}
    </span>
  );
}

/** One variant of a node: its picture or player, its state, "Dùng bản này" or "Huỷ". */
function Variant({ node, job, children }: { node: OutfitNode; job: OutfitJob; children?: ReactNode }) {
  const { project, media, busy, actions } = useContext(OutfitCanvasContext)!;
  const chosen = node.output_job_id === job.id;
  const stale = job.state === 'done' && isStaleVariant(project, node, job);
  const url = jobUrl(media, job.id);
  return (
    <li
      data-testid="variant"
      data-job-id={job.id}
      className={`flex w-24 shrink-0 flex-col gap-1 rounded-lg bg-surface-layer-2 p-1 ring-1 ring-inset ${chosen ? 'ring-status-success-text' : 'ring-transparent'}`}
    >
      <div className="flex flex-wrap items-center gap-1">
        <JobState job={job} />
        {chosen && (
          <span className="inline-flex items-center gap-0.5 rounded bg-status-success-bg px-1 py-0.5 text-[10px] font-medium text-status-success-text">
            <Icon name="check" size={10} />
            Đã chọn
          </span>
        )}
      </div>
      {job.state === 'done' && (url ? children : <p className="text-[10px] text-text-muted">Đang lấy link…</p>)}
      {job.state === 'failed' && <JobError error={job.error} />}
      {stale && (
        <p data-testid="stale-note" className="text-[10px] text-status-warning-text">
          {chosen
            ? 'Đang dùng nhưng được tạo từ đầu vào cũ (node phía trước đã đổi). Hãy Chạy lại.'
            : 'Tạo từ đầu vào cũ (node phía trước đã đổi), nên không chọn được. Hãy Chạy lại.'}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {job.state === 'done' && !chosen && (
          <button type="button" className="btn btn-success nodrag min-h-0 px-1.5 py-0.5 text-[10px]" disabled={busy || stale} onClick={() => actions.accept(job)}>
            Dùng bản này
          </button>
        )}
        {isOpen(job.state) && (
          <button type="button" className="btn btn-ghost nodrag min-h-0 px-1.5 py-0.5 text-[10px]" disabled={busy} onClick={() => actions.cancel(job)}>
            Huỷ
          </button>
        )}
      </div>
    </li>
  );
}

/** The node's variants, newest first, as a strip that scrolls sideways. */
function Variants({ node }: { node: OutfitNode }) {
  const { project, media, names } = useContext(OutfitCanvasContext)!;
  const jobs = jobsOf(project, node.id);
  if (jobs.length === 0) return <p className="text-[11px] text-text-muted">Chưa có biến thể.</p>;
  const name = names.get(node.id) ?? '';
  return (
    <ul aria-label={`Biến thể của ${name}`} className="nowheel flex items-start gap-1.5 overflow-x-auto pb-1">
      {jobs.map((j) => {
        const url = jobUrl(media, j.id);
        return (
          <Variant key={j.id} node={node} job={j}>
            {node.type !== 'image' ? (
              <>
                <VideoPlayer url={url} label={`Video ${j.id.slice(0, 8)}`} className="nodrag h-16 w-full rounded bg-black object-contain" />
                {node.type === 'concat' && url && (
                  <>
                    <p className="text-[10px] text-text-muted">{j.input.transition === 'flash' ? 'Chớp trắng' : 'Cắt thẳng'}</p>
                    <a href={withDownload(url)} className="nodrag inline-flex items-center gap-1 text-[10px] text-primary hover:underline">
                      <Icon name="download" size={12} />
                      Tải mp4
                    </a>
                  </>
                )}
              </>
            ) : (
              // Small on the card; the full picture opens in a new tab.
              <a href={url} target="_blank" rel="noreferrer" className="nodrag block" title="Mở ảnh cỡ thật">
                <Thumb url={url} label={`Ảnh ${j.id.slice(0, 8)}`} height="h-16" />
              </a>
            )}
          </Variant>
        );
      })}
    </ul>
  );
}

/** The start of the node's prompt; "Sửa prompt" opens the editor over the canvas. */
function PromptPreview({ node }: { node: OutfitNode }) {
  const { busy, actions } = useContext(OutfitCanvasContext)!;
  return (
    <div className="flex items-start gap-1.5">
      <p data-testid="prompt-preview" title={node.prompt ?? undefined} className="line-clamp-2 flex-1 break-all font-mono text-[10px] text-text-secondary">
        {node.prompt?.trim() ? node.prompt : 'Chưa có prompt.'}
      </p>
      <button type="button" className="btn btn-ghost nodrag min-h-0 shrink-0 px-1.5 py-0.5 text-[10px]" disabled={busy} onClick={() => actions.openPrompt(node)}>
        Sửa prompt
      </button>
    </div>
  );
}

function RunRow({ node, reason }: { node: OutfitNode; reason: string | null }) {
  const { busy, actions } = useContext(OutfitCanvasContext)!;
  return (
    <div className="flex flex-col gap-1">
      <button type="button" className="btn btn-primary nodrag min-h-0 self-start px-3 py-1 text-xs" disabled={busy || reason !== null} onClick={() => actions.run(node)}>
        <Icon name="play" size={12} />
        Chạy
      </button>
      {reason && (
        <p data-testid="run-reason" className="text-[11px] text-text-muted">
          {reason}
        </p>
      )}
    </div>
  );
}

function FrameBody({ node }: { node: OutfitNode }) {
  const { project, media, busy, actions } = useContext(OutfitCanvasContext)!;
  const video = frameSourceVideo(project, node);
  const frame = node.output_job_id ? (project.jobs.find((j) => j.id === node.output_job_id) ?? null) : null;
  const cantCut = !video
    ? 'Cần một node Gen video có bản đã chọn nối vào.'
    : durationOf(video) === null
      ? 'Video này không có thời lượng, không cắt được.'
      : null;
  return (
    <div className="flex flex-col gap-1.5">
      <p data-testid="frame-cut" className="text-[11px] text-text-secondary">
        {node.cut_seconds === null ? 'Chưa có điểm cắt.' : `Điểm cắt: ${node.cut_seconds.toFixed(2)} s`}
      </p>
      <div className="flex flex-wrap gap-1">
        <button
          type="button"
          className="btn btn-primary nodrag min-h-0 px-2 py-1 text-[11px]"
          disabled={busy || cantCut !== null}
          title={cantCut ?? undefined}
          onClick={() => actions.openCut(node)}
        >
          {node.cut_seconds === null ? 'Chọn điểm cắt' : 'Đổi điểm cắt'}
        </button>
        {node.cut_seconds !== null && (
          <button type="button" className="btn btn-ghost nodrag min-h-0 px-2 py-1 text-[11px]" disabled={busy} onClick={() => actions.setCut(node, null)}>
            Bỏ điểm cắt
          </button>
        )}
      </div>
      {cantCut && <p className="text-[11px] text-text-muted">{cantCut}</p>}
      {frame && (
        <div data-testid="frame-result" className="flex flex-col gap-1">
          <JobState job={frame} />
          {frame.state === 'done' && <Thumb url={jobUrl(media, frame.id)} label="Frame đã cắt" height="h-28" />}
          {frame.state === 'failed' && <JobError error={frame.error} />}
          {(frame.state === 'failed' || frame.state === 'cancelled') && node.cut_seconds !== null && (
            <button
              type="button"
              className="btn btn-ghost nodrag min-h-0 self-start px-2 py-1 text-[11px]"
              disabled={busy}
              onClick={() => actions.setCut(node, node.cut_seconds)}
            >
              Cắt lại frame
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ConcatBody({ node }: { node: OutfitNode }) {
  const { project, busy, names, actions } = useContext(OutfitCanvasContext)!;
  const clips = inputEdges(project, node.id, 'clip');
  return (
    <div className="flex flex-col gap-1.5">
      {clips.length === 0 ? (
        <p className="text-[11px] text-text-muted">Chưa có clip nào nối vào.</p>
      ) : (
        <ol aria-label="Thứ tự clip" className="flex flex-col gap-1">
          {clips.map((e, i) => {
            const source = nodeById(project, e.source_id);
            const name = names.get(e.source_id) ?? '';
            const detail =
              source?.type === 'frame'
                ? source.cut_seconds === null
                  ? 'chưa có điểm cắt'
                  : `đến ${source.cut_seconds.toFixed(2)} s`
                : 'cả clip';
            return (
              <li key={e.id} data-testid="clip" className="flex items-center justify-between gap-1 rounded bg-surface-layer-2 px-1.5 py-1 text-[11px]">
                <span className="truncate">
                  {i + 1}. {name} <span className="text-text-muted">({detail})</span>
                </span>
                <span className="flex gap-0.5">
                  <button
                    type="button"
                    className="btn btn-ghost nodrag min-h-0 px-1 py-0.5 text-[11px]"
                    aria-label={`Đưa ${name} lên`}
                    disabled={busy || i === 0}
                    onClick={() => actions.moveClip(node, i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost nodrag min-h-0 px-1 py-0.5 text-[11px]"
                    aria-label={`Đưa ${name} xuống`}
                    disabled={busy || i === clips.length - 1}
                    onClick={() => actions.moveClip(node, i, 1)}
                  >
                    ↓
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      <fieldset className="flex flex-wrap items-center gap-3 text-[11px]">
        <legend className="sr-only">Kiểu chuyển cảnh</legend>
        {(['cut', 'flash'] as const).map((t) => (
          <label key={t} className="nodrag inline-flex items-center gap-1">
            <input
              type="radio"
              name={`transition-${node.id}`}
              value={t}
              checked={node.transition === t}
              disabled={busy}
              onChange={() => actions.setTransition(node, t)}
            />
            {t === 'cut' ? 'Cắt thẳng' : 'Chớp trắng'}
          </label>
        ))}
      </fieldset>
    </div>
  );
}

const STRIP: Record<OutfitJobState, string> = {
  pending: 'bg-status-warning-text',
  running: 'bg-primary animate-pulse',
  done: 'bg-status-success-text',
  failed: 'bg-status-error-text',
  cancelled: 'bg-transparent',
};

const handleClass = '!h-3 !w-3 !border-2 !border-surface-layer-1 !bg-text-muted hover:!bg-primary';

/**
 * One card for every node type: a header with its step number and name (and START / SWAP on a `Gen ảnh`), a
 * handle per input slot on the left, the output handle on the right, and the body of its type.
 */
export function OutfitNodeCard({ id, selected }: NodeProps) {
  const ctx = useContext(OutfitCanvasContext);
  const node = ctx ? nodeById(ctx.project, id) : undefined;
  if (!ctx || !node) return null;
  const { project, media, busy, names, steps, actions } = ctx;
  const name = names.get(id) ?? id;
  const step = steps.get(id);
  const mode = modeOf(project, node);
  const latest = jobsOf(project, id)[0];
  const running = jobsOf(project, id).some((j) => isOpen(j.state));
  const reason = isRunnableType(node.type) ? missingInputs(project, node) : null;

  return (
    <section
      aria-label={name}
      data-testid="outfit-node"
      data-node-id={id}
      className={`relative flex w-72 flex-col gap-1 rounded-xl bg-surface-layer-1 py-2.5 pl-4 pr-3 text-text-primary shadow-lg ring-1 ${
        selected ? 'ring-primary' : 'ring-border-prominent'
      }`}
    >
      <span aria-hidden className={`absolute inset-y-0 left-0 w-1 rounded-l-xl ${latest ? STRIP[latest.state] : 'bg-transparent'}`} />
      <header className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          {step !== undefined && (
            <span data-testid="step-badge" className="shrink-0 rounded bg-primary-container px-1.5 py-0.5 text-[10px] font-semibold text-on-primary-container">
              Bước {step}
            </span>
          )}
          <h3 className="truncate text-sm font-semibold">{name}</h3>
        </span>
        <span className="flex items-center gap-1">
          {mode && (
            <span data-testid="mode-badge" className="rounded bg-surface-layer-3 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-text-secondary">
              {mode}
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost nodrag min-h-0 px-1.5 py-0.5 text-[11px]"
            aria-label={`Xoá node ${name}`}
            disabled={busy || running}
            title={running ? 'Node đang có job chờ hoặc đang chạy; hãy huỷ job trước khi xoá.' : undefined}
            onClick={() => actions.remove(node)}
          >
            ✕
          </button>
        </span>
      </header>

      {SLOT_RULES[node.type].map((rule) => (
        <div key={rule.slot} className="relative -ml-4 pl-4 text-[11px] text-text-muted">
          <Handle type="target" position={Position.Left} id={rule.slot} className={handleClass} aria-label={`Ô ${SLOT_LABELS[rule.slot]}`} />
          {SLOT_LABELS[rule.slot]}
          {rule.min === 0 ? ' (không bắt buộc)' : ''}
          {rule.slot === 'clip' ? ` (${inputEdges(project, id, 'clip').length})` : ''}
        </div>
      ))}

      {isInputType(node.type) && <Thumb url={media[mediaKey({ kind: 'outfit_upload', id })]} label={name} height="h-52" />}
      {(node.type === 'image' || node.type === 'video') && <PromptPreview node={node} />}
      {node.type === 'frame' && <FrameBody node={node} />}
      {node.type === 'concat' && <ConcatBody node={node} />}
      {isRunnableType(node.type) && (
        <>
          <RunRow node={node} reason={reason} />
          <Variants node={node} />
        </>
      )}

      {node.type !== 'concat' && <Handle type="source" position={Position.Right} id="out" className={handleClass} aria-label="Đầu ra" />}
    </section>
  );
}
