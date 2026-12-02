import { useEffect, useRef, useState } from 'react';
import { getMediaLinks } from '../api/client';
import type { VideoListItem } from '../api/types';
import { Icon } from '../components/Icon';
import { episodeFileName, FINAL_STAGES } from './format';

function episodeRank(v: VideoListItem): number {
  const e = v.episode;
  if (!e) return Number.MAX_SAFE_INTEGER;
  return e.compilation ? e.compilation[1] + 0.5 : (e.number ?? Number.MAX_SAFE_INTEGER);
}

export function BulkDownloadButton({ selected, busy }: { selected: VideoListItem[]; busy: boolean }) {
  const running = useRef(false);
  const controller = useRef<InstanceType<typeof window.AbortController> | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  // Episode order, so the files land in the folder the way the series is watched.
  const videos = selected
    .filter((v) => FINAL_STAGES.includes(v.stage))
    .sort((a, b) => a.collection.name.localeCompare(b.collection.name) || episodeRank(a) - episodeRank(b));

  useEffect(() => () => controller.current?.abort(), []);

  async function download() {
    if (running.current) return;
    running.current = true;
    setDownloading(true);
    setErrors([]);
    const abort = new window.AbortController();
    controller.current = abort;
    let sent = 0;
    const failed: string[] = [];
    // Fetch each link just before use, and hold only one video's bytes at a time.
    for (const [index, video] of videos.entries()) {
      if (abort.signal.aborted) break;
      setProgress(`Đang tải ${index + 1}/${videos.length} video…`);
      try {
        if (video.current_gen === null) throw new Error('Chưa có generation để tải.');
        const links = await getMediaLinks(video.aweme_id, video.current_gen, ['final']);
        if (abort.signal.aborted) break;
        const link = links.find((l) => l.kind === 'final' && l.available && l.url);
        if (!link?.url) throw new Error('Chưa có bản MP4 cuối.');
        const res = await fetch(link.url, { signal: abort.signal });
        if (!res.ok) throw new Error(`Không tải được MP4 (HTTP ${res.status}).`);
        const blob = await res.blob();
        if (abort.signal.aborted) break;
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = episodeFileName(video.collection.name, video.episode, video.aweme_id, video.current_gen, 'mp4');
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        // Give the browser time to consume the blob before releasing it.
        setTimeout(() => URL.revokeObjectURL(url), 1_000);
        sent += 1;
      } catch (err) {
        if (abort.signal.aborted) break;
        failed.push(`${video.aweme_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!abort.signal.aborted) {
      setProgress(`Đã gửi ${sent}/${videos.length} video sang trình duyệt để lưu.${selected.length > videos.length ? ` Bỏ qua ${selected.length - videos.length} video chưa có bản cuối.` : ''}`);
      setErrors(failed);
      setDownloading(false);
    }
    running.current = false;
  }

  if (videos.length === 0) return null;
  return (
    <div className="flex max-w-sm flex-col gap-1">
      <button type="button" disabled={busy || downloading} onClick={() => void download()} className="btn btn-primary">
        <Icon name="download" />
        {downloading ? 'Đang tải…' : `Tải về máy (${videos.length})`}
      </button>
      {progress ? (
        <p role="status" className="text-xs text-text-secondary">
          {progress} Nếu trình duyệt hỏi, hãy cho phép tải nhiều tệp.
        </p>
      ) : null}
      {errors.length > 0 ? <p role="alert" className="break-words text-xs text-status-error-text">Tải lỗi: {errors.join('; ')}</p> : null}
    </div>
  );
}
