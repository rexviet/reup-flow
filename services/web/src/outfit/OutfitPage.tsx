import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { createOutfitProject, deleteOutfitProject, listOutfitProjects } from '../api/client';
import type { OutfitProjectSummary } from '../api/types';
import { useConfirm } from '../dashboard/ConfirmDialog';
import { errorText } from '../products/format';

/**
 * The canvas brings React Flow; loaded only when a project is opened, not with the rest of the
 * dashboard. The app has no error boundary, so a chunk that fails to load (a dropped connection,
 * a chunk name gone after a redeploy) shows a message instead of blanking the page.
 */
const OutfitCanvas = lazy(() =>
  import('./OutfitCanvas')
    .then((m) => ({ default: m.OutfitCanvas }))
    .catch(() => ({
      default: () => (
        <p role="alert" className="card text-sm text-status-error-text">
          Không tải được canvas. Hãy tải lại trang.
        </p>
      ),
    })),
);

/** The server takes at most this many outfits (outfit.schemas.ts MAX_OUTFITS). */
export const MAX_OUTFITS = 20;
const IMAGE_TYPES = 'image/jpeg,image/png,image/webp';

/** A local preview of a picked file, released when it leaves the screen. */
function FilePreview({ file, className }: { file: File; className: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (typeof URL.createObjectURL !== 'function') return;
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url ? <img src={url} alt={file.name} className={className} /> : <span className={className} />;
}

interface PickedOutfit {
  key: number;
  file: File;
}

/** Name, character, optional background and the outfits in the order they are worn; one multipart call. */
function NewProjectForm() {
  const [name, setName] = useState('');
  const [character, setCharacter] = useState<File | null>(null);
  const [background, setBackground] = useState<File | null>(null);
  const [outfits, setOutfits] = useState<PickedOutfit[]>([]);
  const [nextKey, setNextKey] = useState(0);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addOutfits = (files: FileList | null) => {
    if (!files) return;
    const picked = [...files].map((file, i) => ({ key: nextKey + i, file }));
    setNextKey((k) => k + picked.length);
    setOutfits((prev) => [...prev, ...picked]);
  };
  const move = (index: number, delta: number) =>
    setOutfits((prev) => {
      const next = [...prev];
      const [it] = next.splice(index, 1);
      next.splice(index + delta, 0, it!);
      return next;
    });

  const tooMany = outfits.length > MAX_OUTFITS;
  const canCreate = name.trim() !== '' && character !== null && outfits.length > 0 && !tooMany && !creating;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    setCreating(true);
    setError(null);
    try {
      const p = await createOutfitProject({ name: name.trim(), character: character!, outfits: outfits.map((o) => o.file), background });
      window.location.hash = `#/outfit/${p.id}`;
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <section aria-labelledby="new-outfit-title" className="card flex flex-col gap-3">
      <h2 id="new-outfit-title" className="card-title">
        Dự án mới
      </h2>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex max-w-md flex-col gap-1 text-xs text-text-secondary">
          Tên dự án
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} className="field" />
        </label>
        <div className="flex flex-wrap gap-4">
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            Ảnh nhân vật
            <input type="file" accept={IMAGE_TYPES} onChange={(e) => setCharacter(e.target.files?.[0] ?? null)} />
            {character && <FilePreview file={character} className="h-32 w-[4.5rem] rounded object-cover" />}
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            Ảnh nền (không bắt buộc)
            <input type="file" accept={IMAGE_TYPES} onChange={(e) => setBackground(e.target.files?.[0] ?? null)} />
            {background && <FilePreview file={background} className="h-32 w-[4.5rem] rounded object-cover" />}
          </label>
        </div>
        <p className="text-xs text-text-muted">
          Đoạn nhảy đầu tiên giữ nguyên trang phục gốc của nhân vật; mỗi trang phục sau là một đoạn mới ({outfits.length} trang phục →{' '}
          {outfits.length + 1} đoạn nhảy). Dự án mở ra trên canvas với chuỗi node đã nối sẵn; không có gì tốn phí chạy cho đến khi bấm “Chạy”.
        </p>
        <p className="text-xs text-text-muted">
          {background
            ? 'Có ảnh nền: dự án dùng bộ prompt cho ảnh nền (nhân vật đứng trong cảnh của ảnh nền, các outfit sau giữ nền đó).'
            : 'Không có ảnh nền: dự án dùng bộ prompt phông studio xám. Chọn một ảnh nền sẽ chuyển sang bộ prompt cho ảnh nền.'}
        </p>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            Trang phục (theo thứ tự mặc, tối đa {MAX_OUTFITS})
            <input
              type="file"
              accept={IMAGE_TYPES}
              multiple
              onChange={(e) => {
                addOutfits(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          {outfits.length > 0 && (
            <ol className="flex flex-wrap gap-2" aria-label="Trang phục theo thứ tự">
              {outfits.map((o, i) => (
                <li key={o.key} data-testid="picked-outfit" className="flex w-24 flex-col gap-1 rounded bg-surface-layer-2 p-1.5 text-[11px]">
                  <FilePreview file={o.file} className="aspect-[9/16] w-full rounded object-cover" />
                  <span className="truncate" title={o.file.name}>
                    {i + 1}. {o.file.name}
                  </span>
                  <span className="flex gap-1">
                    <button type="button" className="btn btn-ghost px-1 text-[11px]" aria-label={`Đưa ${o.file.name} lên`} disabled={i === 0} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost px-1 text-[11px]"
                      aria-label={`Đưa ${o.file.name} xuống`}
                      disabled={i === outfits.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost px-1 text-[11px]"
                      aria-label={`Bỏ ${o.file.name}`}
                      onClick={() => setOutfits((prev) => prev.filter((p) => p.key !== o.key))}
                    >
                      ✕
                    </button>
                  </span>
                </li>
              ))}
            </ol>
          )}
          {tooMany && <p className="text-xs text-status-error-text">Tối đa {MAX_OUTFITS} trang phục.</p>}
        </div>
        <div>
          <button type="submit" className="btn btn-primary" disabled={!canCreate}>
            {creating ? 'Đang tải lên…' : 'Tạo dự án'}
          </button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-status-error-text">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

function ProjectList() {
  const [items, setItems] = useState<OutfitProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const { ask, dialog } = useConfirm();

  useEffect(() => {
    let cancelled = false;
    listOutfitProjects()
      .then((r) => {
        if (!cancelled) {
          setItems(r.items);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [reload]);

  const remove = async (p: OutfitProjectSummary) => {
    if (!(await ask(`Xoá dự án “${p.name}” cùng mọi ảnh, video đã tải lên và đã tạo?`))) return;
    try {
      await deleteOutfitProject(p.id);
    } catch (err) {
      setError(errorText(err));
    }
    setReload((n) => n + 1);
  };

  return (
    <section aria-labelledby="outfit-list-title" className="card flex flex-col gap-3">
      <h2 id="outfit-list-title" className="card-title">
        Dự án đổi trang phục
      </h2>
      {error && (
        <p role="alert" className="text-xs text-status-error-text">
          {error}
        </p>
      )}
      {items === null && !error && <p className="text-xs text-text-muted">Đang tải…</p>}
      {items?.length === 0 && <p className="text-xs text-text-muted">Chưa có dự án nào.</p>}
      {items && items.length > 0 && (
        <ul className="flex flex-col divide-y divide-border-subtle">
          {items.map((p) => (
            <li key={p.id} data-testid="outfit-project-row" className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <a href={`#/outfit/${p.id}`} className="text-primary hover:underline">
                {p.name}
              </a>
              <span className="flex items-center gap-3 text-xs text-text-muted">
                {p.node_count} node · {new Date(p.created_at).toLocaleString('vi-VN')}
                <button type="button" className="btn btn-ghost text-xs" onClick={() => void remove(p)}>
                  Xoá
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {dialog}
    </section>
  );
}

/** `#/outfit`: the projects and a new-project form; `#/outfit/<id>`: one project's node canvas. */
export function OutfitPage({ projectId }: { projectId?: string }) {
  if (projectId) {
    return (
      <Suspense fallback={<p className="card text-sm text-text-muted">Đang tải canvas…</p>}>
        <OutfitCanvas key={projectId} projectId={projectId} />
      </Suspense>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <NewProjectForm />
      <ProjectList />
    </div>
  );
}
