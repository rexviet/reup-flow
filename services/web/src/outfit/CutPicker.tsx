import { useEffect, useRef, useState } from 'react';

export interface CutPickerProps {
  /** Signed URL of the accepted video; renewed links keep the picked frame. */
  url: string | undefined;
  /** Seconds, as ffprobe measured the video. */
  duration: number;
  fps: number;
  /** The cut set now, or null. */
  cut: number | null;
  /** The last outfit: the cut only trims the end and may be removed. */
  last: boolean;
  busy: boolean;
  onSetCut: (seconds: number | null) => void;
}

/** The frame a time falls in (a hair of tolerance for times printed or stored in decimals). */
export const frameAt = (seconds: number, fps: number) => Math.floor(seconds * fps + 1e-6);

/**
 * Picks a cut on a frame grid: the scrubber and the one-frame steps move the paused video, which
 * is the preview. The chosen time is the middle of the frame, `(frame + 0.5) / fps`: the browser
 * shows that frame for it (a seek to a frame's exact start can land a microsecond early and show
 * the one before), and the worker's frame "at or before the cut" is the same one, with half a frame
 * of margin either way. A cut must lie inside the video.
 */
export function CutPicker({ url, duration, fps, cut, last, busy, onSetCut }: CutPickerProps) {
  const ref = useRef<HTMLVideoElement>(null);
  // The last frame whose middle lies before the end; frame 0 is allowed (its middle is above 0).
  const maxFrame = Math.max(0, Math.ceil(duration * fps - 0.5 - 1e-6) - 1);
  const clamp = (f: number) => Math.min(maxFrame, Math.max(0, f));
  const [frame, setFrame] = useState(() => clamp(cut === null ? maxFrame : frameAt(cut, fps)));
  const seconds = (frame + 0.5) / fps;

  // The paused video follows the picked frame (also after a renewed URL loads); a playing one leads.
  const seek = () => {
    const video = ref.current;
    if (!video || !video.paused || Math.abs(video.currentTime - seconds) < 1e-3) return;
    try {
      video.currentTime = seconds;
    } catch {
      // Not seekable yet; `loadedmetadata` seeks again.
    }
  };
  useEffect(seek);

  const pause = () => {
    const video = ref.current;
    if (video && !video.paused) video.pause();
  };
  const step = (delta: number) => {
    pause();
    setFrame((f) => clamp(f + delta));
  };

  const atCut = cut !== null && frameAt(cut, fps) === frame;
  return (
    <div className="flex flex-col gap-2" data-testid="cut-picker">
      {url ? (
        <video
          ref={ref}
          src={url}
          preload="auto"
          muted
          playsInline
          aria-label="Video để chọn điểm cắt"
          className="aspect-[9/16] max-h-[28rem] w-full rounded bg-black object-contain"
          onLoadedMetadata={seek}
          onTimeUpdate={() => {
            const video = ref.current;
            if (video && !video.paused) setFrame(clamp(frameAt(video.currentTime, fps)));
          }}
        />
      ) : (
        <p className="flex aspect-[9/16] max-h-[28rem] items-center justify-center rounded bg-surface-container-lowest text-xs text-text-muted">
          Đang lấy link video…
        </p>
      )}
      <input
        type="range"
        aria-label="Thời điểm cắt"
        min={0}
        max={maxFrame}
        step={1}
        value={frame}
        onChange={(e) => {
          pause();
          setFrame(clamp(Math.round(Number(e.target.value))));
        }}
        className="w-full"
      />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" className="btn btn-ghost text-xs" onClick={() => step(-1)} disabled={frame <= 0}>
          ◀ 1 khung
        </button>
        <span data-testid="cut-time" className="font-mono">
          {(frame / fps).toFixed(2)} s · khung {frame}/{maxFrame}
        </span>
        <button type="button" className="btn btn-ghost text-xs" onClick={() => step(1)} disabled={frame >= maxFrame}>
          1 khung ▶
        </button>
        <button
          type="button"
          className="btn btn-ghost text-xs"
          onClick={() => {
            const video = ref.current;
            if (video?.paused) void Promise.resolve(video.play?.()).catch(() => undefined);
            else pause();
          }}
        >
          Phát / dừng
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" className="btn btn-primary text-xs" disabled={busy || atCut} onClick={() => onSetCut(seconds)}>
          {last ? 'Cắt bớt đoạn cuối tại đây' : 'Đặt điểm cắt tại đây'}
        </button>
        {last && cut !== null && (
          <button type="button" className="btn btn-ghost text-xs" disabled={busy} onClick={() => onSetCut(null)}>
            Bỏ cắt (giữ cả video)
          </button>
        )}
        <span className="text-text-muted">
          {cut === null
            ? last
              ? 'Chưa cắt: dùng cả video.'
              : 'Chưa có điểm cắt.'
            : `Điểm cắt hiện tại: khung ${frameAt(cut, fps)} (${(frameAt(cut, fps) / fps).toFixed(2)} s).`}
        </span>
      </div>
    </div>
  );
}
