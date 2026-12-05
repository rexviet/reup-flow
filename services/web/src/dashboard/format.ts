import type { IconName } from '../components/Icon';
import type { CollectionKind, DashboardActionName, Episode, LocalizingStep, Stage, VideoCollectionRef, VideoListItem } from '../api/types';

export const STAGE_LABELS: Record<Stage, string> = {
  downloading: 'Đang tải',
  download_failed: 'Tải lỗi',
  held: 'Đang giữ',
  queued: 'Chờ chạy',
  localizing: 'Đang localize',
  dispatch_failed: 'Gửi lỗi',
  run_failed: 'Chạy lỗi',
  skipped: 'Bỏ qua',
  awaiting_review: 'Chờ duyệt',
  returned: 'Đã trả về',
  render_queued: 'Chờ render',
  rendering: 'Đang render',
  render_failed: 'Render lỗi',
  rendered: 'Đã render',
  published: 'Đã đăng',
};

export const STEP_LABELS: Record<LocalizingStep, string> = {
  prepare: 'chuẩn bị',
  translate: 'dịch',
  dub: 'lồng tiếng',
  review: 'kiểm tra',
  unknown: 'không rõ',
};

export type StageTone = 'neutral' | 'active' | 'warn' | 'bad' | 'good';

export const STAGE_TONES: Record<Stage, StageTone> = {
  downloading: 'active',
  download_failed: 'bad',
  held: 'neutral',
  queued: 'neutral',
  localizing: 'active',
  dispatch_failed: 'bad',
  run_failed: 'bad',
  skipped: 'neutral',
  awaiting_review: 'warn',
  returned: 'warn',
  render_queued: 'active',
  rendering: 'active',
  render_failed: 'bad',
  rendered: 'good',
  published: 'good',
};

export const TONE_CLASSES: Record<StageTone, string> = {
  neutral: 'bg-status-idle-bg text-status-idle-text ring-status-idle-border',
  active: 'bg-status-active-bg text-status-active-text ring-status-active-border',
  warn: 'bg-status-warning-bg text-status-warning-text ring-status-warning-border',
  bad: 'bg-status-error-bg text-status-error-text ring-status-error-border',
  good: 'bg-status-success-bg text-status-success-text ring-status-success-border',
};

/** Every stage badge carries an icon as well as a colour, so status never rests on colour alone. */
export const TONE_ICONS: Record<StageTone, IconName> = {
  neutral: 'circle',
  active: 'spinner',
  warn: 'warning',
  bad: 'x-circle',
  good: 'check-circle',
};

export function stageText(item: Pick<VideoListItem, 'stage' | 'step' | 'unknown'>): string {
  const base = STAGE_LABELS[item.stage] ?? item.stage;
  const step = item.step ? ` (${STEP_LABELS[item.step] ?? item.step})` : '';
  return `${base}${step}${item.unknown ? ' ?' : ''}`;
}

export const ACTION_LABELS: Record<DashboardActionName, string> = {
  localize: 'Đưa vào localization',
  retry_download: 'Tải lại',
  resume: 'Chạy tiếp từ bước lỗi',
  bypass_skip: 'Chạy tiếp, bỏ qua lọc',
  rerun: 'Chạy lại',
  approve: 'Duyệt',
  return: 'Trả về',
  rerender: 'Render lại',
  mark_published: 'Đánh dấu đã đăng',
  mark_unpublished: 'Bỏ đánh dấu đã đăng',
  open_studio: 'Mở Studio',
  save_to_folder: 'Lưu vào thư mục',
  delete: 'Xoá',
};

/** The buttons worth showing at each stage. The server re-checks every one; this only hides the pointless ones. */
export const ACTIONS_BY_STAGE: Partial<Record<Stage, DashboardActionName[]>> = {
  download_failed: ['retry_download'],
  held: ['localize'],
  dispatch_failed: ['rerun'],
  run_failed: ['resume', 'rerun'],
  queued: ['rerun', 'delete'],
  skipped: ['bypass_skip'],
  awaiting_review: ['open_studio', 'approve', 'return'],
  returned: ['open_studio', 'approve', 'rerun'],
  render_queued: ['open_studio'],
  rendering: ['open_studio'],
  render_failed: ['open_studio', 'rerender'],
  rendered: ['open_studio', 'rerender', 'mark_published'],
  published: ['open_studio', 'mark_unpublished'],
};

/**
 * The skips "Chạy tiếp, bỏ qua lọc" can set aside; the server keeps the same list. A file with
 * no video stream (`skipped_no_video`) is not one: there is nothing to localize.
 */
export const BYPASSABLE_SKIPS: readonly string[] = ['skipped_ad'];

/** The buttons worth showing for a video: its stage's, less a skip bypass its skip does not allow. */
export function actionsFor(stage: Stage, runStatus: string | null | undefined): DashboardActionName[] {
  const actions = ACTIONS_BY_STAGE[stage] ?? [];
  return actions.filter((a) => a !== 'bypass_skip' || (runStatus != null && BYPASSABLE_SKIPS.includes(runStatus)));
}

/** Actions that spend GPU time or LLM money and so ask first, naming how many videos. */
export const CONFIRMED_ACTIONS: readonly DashboardActionName[] = ['localize', 'resume', 'bypass_skip', 'rerun', 'approve', 'rerender', 'delete'];

export function relativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return '-';
  const ms = nowMs - Date.parse(iso);
  if (Number.isNaN(ms)) return '-';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} giây`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} phút`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} giờ`;
  return `${Math.round(h / 24)} ngày`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('vi-VN', { timeZone: 'Asia/Saigon', hour12: false });
}

/** "14:05" in Saigon time; the date as well when it is not within the last 20 hours. */
export function formatClock(iso: string, nowMs: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  if (nowMs - d.getTime() > 20 * 3600 * 1000) return formatDateTime(iso);
  return d.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Saigon', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** What to do on a render machine left on old code (the file sits at the repo root). */
export const UPDATE_RENDER_MACHINE = 'Trên máy đó, bấm đúp file cap-nhat-may-render.bat trong thư mục reup-flow.';

export function formatUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}

/** `hh:mm` of a total length, hours not capped at 24: 248 minutes is `04:08`. */
export function formatHoursMinutes(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** `m:ss` or `h:mm:ss` for a video length; null when the length is unknown. */
export function formatDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export const COLLECTION_KIND_LABELS: Record<CollectionKind, string> = {
  channel: 'Kênh',
  mix: '合集',
  manual: 'Tạo tay',
};

/** "Phim A · Tập 3" for a 合集 episode, the bare name otherwise. */
export function collectionText(collection: VideoCollectionRef, episode: Episode | null | undefined): string {
  const label = episodeLabel(episode);
  return label === null ? collection.name : `${collection.name} · ${label}`;
}

/** `Tập 3` (`Tập 03` padded), `Tổng hợp 1-4`, `Ngoại truyện`, or null. */
export function episodeLabel(e: Episode | null | undefined, pad = false): string | null {
  if (!e) return null;
  if (e.compilation) return `Tổng hợp ${e.compilation[0]}-${e.compilation[1]}`;
  if (e.number === null) return e.source === 'manual' ? 'Ngoại truyện' : null;
  return `Tập ${pad ? String(e.number).padStart(2, '0') : e.number}`;
}

/** Why the dashboard gave this number, for a tooltip. */
export function episodeHint(e: Episode | null | undefined): string | undefined {
  if (!e) return undefined;
  if (e.compilation) return 'Bản tổng hợp nhiều tập';
  if (e.source === 'manual') return 'Số tập đã sửa tay';
  if (e.source === 'douyin') return 'Số tập theo 合集 trên Douyin';
  if (e.source === 'desc') return 'Số tập đọc từ mô tả video';
  if (e.source === 'order') return 'Đoán theo thứ tự đăng: mô tả không ghi số tập';
  return undefined;
}

/**
 * `Nova - Tập 03 - g2.mp4`, as the server names a downloaded final, so files sort by episode
 * in a folder and say which series they are.
 */
export function episodeFileName(collectionName: string, episode: Episode | null, awemeId: string, generation: number, ext: string): string {
  // eslint-disable-next-line no-control-regex
  const series = collectionName.replace(/[\u0000-\u001f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Video';
  return `${series} - ${episodeLabel(episode, true) ?? awemeId} - g${generation}.${ext}`;
}

/**
 * The API does not expose the Mac's export root (REVIEW_WORKER_EXPORT_ROOT lives only on the Mac
 * worker), so the folder is shown under this neutral label rather than an invented path.
 */
export const SAVE_ROOT_LABEL = 'Thư mục gốc trên Mac';

/** Stages whose current generation has a final file, so "Lưu vào thư mục" makes sense. */
export const FINAL_STAGES: readonly Stage[] = ['rendered', 'published'];

/**
 * The validation messages of a failed request, by the field they name. A 400 from the API lists
 * `<field>: <message>` per issue (`ApiError.messages`); a message naming no known field goes under
 * `''`, so the form can still show it.
 */
export function fieldErrorsOf(err: unknown, fields: readonly string[]): Record<string, string> {
  const raw = (err as { messages?: unknown } | null)?.messages;
  const messages =
    Array.isArray(raw) && raw.every((m) => typeof m === 'string')
      ? (raw as string[])
      : [err instanceof Error ? err.message : String(err)];
  const out: Record<string, string> = {};
  for (const message of messages) {
    const cut = message.indexOf(': ');
    const field = cut > 0 ? message.slice(0, cut) : '';
    const key = fields.includes(field) ? field : '';
    const text = key ? message.slice(cut + 2) : message;
    out[key] = out[key] ? `${out[key]}; ${text}` : text;
  }
  return out;
}
