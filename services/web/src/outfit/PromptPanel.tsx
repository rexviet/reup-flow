import { useEffect, useState } from 'react';
import type { OutfitNode, OutfitProject, OutfitPromptDefaults } from '../api/types';
import { defaultPromptName } from './graph';

/** The server's limit on a node's prompt (outfit.schemas.ts). */
const MAX_PROMPT_CHARS = 20_000;

export interface PromptPanelProps {
  project: OutfitProject;
  node: OutfitNode;
  name: string;
  /** Null until loaded (or when the server could not give them). */
  defaults: OutfitPromptDefaults | null;
  busy: boolean;
  /** Resolves with the error text, or null once saved. */
  onSave: (prompt: string) => Promise<string | null>;
  onClose: () => void;
}

/**
 * A node's prompt, over the canvas (the prompts are long). "Prompt mặc định" fills the default
 * for the node's current wiring; nothing is sent before "Lưu prompt", and a saved prompt only
 * affects runs from now on.
 */
export function PromptPanel({ project, node, name, defaults, busy, onSave, onClose }: PromptPanelProps) {
  const saved = node.prompt ?? '';
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: { key: string }) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const defaultName = defaultPromptName(project, node);
  const defaultText = defaultName && defaults ? defaults[defaultName] : null;

  const save = async () => {
    setSaving(true);
    setError(null);
    // The canvas shows its errors under this overlay, so a refused save says so here too.
    const failed = await onSave(draft);
    setSaving(false);
    if (failed === null) onClose();
    else setError(failed);
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-label={`Prompt của ${name}`} className="card flex max-h-full w-full max-w-2xl flex-col gap-3 overflow-y-auto">
        <h3 className="card-title">Prompt: {name}</h3>
        <p className="text-xs text-text-muted">
          Lưu chỉ áp dụng cho lần Chạy sau; job đang chờ hoặc đang chạy giữ prompt cũ. Sửa prompt không xoá kết quả nào.
        </p>
        <textarea
          aria-label="Prompt"
          autoFocus
          maxLength={MAX_PROMPT_CHARS}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={14}
          className="field font-mono text-xs"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn-primary text-xs"
            disabled={busy || saving || draft === saved || draft.trim() === ''}
            onClick={() => void save()}
          >
            {saving ? 'Đang lưu…' : 'Lưu prompt'}
          </button>
          <button
            type="button"
            className="btn btn-ghost text-xs"
            disabled={defaultText === null || defaultText === draft}
            title={defaultText === null ? 'Chưa tải được prompt mặc định.' : `Prompt mặc định cho cách nối hiện tại (${defaultName}).`}
            onClick={() => setDraft(defaultText ?? draft)}
          >
            Prompt mặc định
          </button>
          <button type="button" className="btn btn-ghost text-xs" onClick={onClose}>
            {draft === saved ? 'Đóng' : 'Bỏ thay đổi'}
          </button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-status-error-text">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
