import { useRef, useState, type ElementRef } from 'react';
import { useReactFlow } from '@xyflow/react';
import type { OutfitInputNodeType, OutfitNodeType, OutfitWorkNodeType } from '../api/types';
import { INPUT_NODE_TYPES, isInputType, NODE_LABELS, WORK_NODE_TYPES } from './graph';

const IMAGE_TYPES = 'image/jpeg,image/png,image/webp';

export interface AddNodePaletteProps {
  busy: boolean;
  onAddWork: (type: OutfitWorkNodeType, at: { x: number; y: number }) => void;
  onAddInput: (type: OutfitInputNodeType, at: { x: number; y: number }, file: File) => void;
}

/**
 * "Thêm node": one button per node type. A new node lands in the middle of the visible canvas;
 * an input type asks for its image first. Lives inside `<ReactFlow>` for the screen-to-canvas
 * position.
 */
export function AddNodePalette({ busy, onAddWork, onAddInput }: AddNodePaletteProps) {
  const { screenToFlowPosition } = useReactFlow();
  const fileRef = useRef<ElementRef<'input'>>(null);
  const [picking, setPicking] = useState<OutfitInputNodeType | null>(null);

  const center = () => {
    const pane = fileRef.current?.closest('.react-flow')?.getBoundingClientRect();
    const at = pane
      ? screenToFlowPosition({ x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 })
      : screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    return { x: Math.round(at.x), y: Math.round(at.y) };
  };

  const add = (type: OutfitNodeType) => {
    if (isInputType(type)) {
      setPicking(type);
      fileRef.current?.click();
    } else {
      onAddWork(type, center());
    }
  };

  return (
    <div
      role="toolbar"
      aria-label="Thêm node"
      className="flex flex-wrap items-center gap-1 rounded-full bg-surface-layer-2/95 px-2 py-1 shadow-lg ring-1 ring-border-prominent"
    >
      <span aria-hidden className="px-1 text-sm text-text-muted">
        +
      </span>
      {[...INPUT_NODE_TYPES, ...WORK_NODE_TYPES].map((type) => (
        <button
          key={type}
          type="button"
          className="btn min-h-0 rounded-full px-2.5 py-1 text-[11px] text-text-secondary hover:bg-surface-layer-3 hover:text-text-primary"
          disabled={busy}
          onClick={() => add(type)}
        >
          {NODE_LABELS[type]}
        </button>
      ))}
      <input
        ref={fileRef}
        type="file"
        accept={IMAGE_TYPES}
        aria-label="Ảnh cho node mới"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file && picking) onAddInput(picking, center(), file);
          setPicking(null);
        }}
      />
    </div>
  );
}
