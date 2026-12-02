import { useState } from 'react';
import { setEpisode } from '../api/client';
import type { Episode } from '../api/types';
import { episodeHint, episodeLabel } from './format';

/**
 * Sets a video's episode by hand when the automatic numbering got it wrong: a number, a side
 * story that is not an episode, or back to the automatic numbering.
 */
export function EpisodeEditor({ awemeId, episode, onChanged }: { awemeId: string; episode: Episode | null; onChanged: () => void }) {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const number = Number(value);
  const valid = value !== '' && Number.isInteger(number) && number >= 1 && number <= 999;
  const manual = episode?.source === 'manual';

  function save(next: number | 'extra' | null) {
    setSaving(true);
    setError(null);
    void setEpisode(awemeId, next)
      .then((res) => {
        if (res.skipped[0]) setError(res.skipped[0].reason);
        else setValue('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        setSaving(false);
        onChanged();
      });
  }

  return (
    <form
      data-testid="episode-editor"
      className="mt-3 flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save(number);
      }}
    >
      <span className="text-xs text-text-secondary">
        Số tập: <strong className="text-text-primary">{episodeLabel(episode) ?? 'chưa có'}</strong>
        {episode ? <span className="ml-1">({episodeHint(episode)})</span> : null}
      </span>
      <label htmlFor="episode-input" className="sr-only">
        Sửa số tập
      </label>
      <input
        id="episode-input"
        type="number"
        min={1}
        max={999}
        inputMode="numeric"
        placeholder="Tập…"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="field w-20"
      />
      <button type="submit" disabled={saving || !valid} className="btn btn-ghost">
        Lưu số tập
      </button>
      <button type="button" disabled={saving || (manual && episode?.number === null)} onClick={() => save('extra')} className="btn btn-ghost">
        Ngoại truyện
      </button>
      {manual ? (
        <button type="button" disabled={saving} onClick={() => save(null)} className="btn btn-ghost" title="Bỏ số sửa tay, đánh số tự động lại">
          Tự động
        </button>
      ) : null}
      {error ? (
        <span role="alert" className="text-xs text-status-error-text">
          {error}
        </span>
      ) : null}
    </form>
  );
}
