import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getBezierPath,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  type Connection,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type Node,
  type NodeChange,
  type OnConnectEnd,
  useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  acceptOutfitJob,
  cancelOutfitJob,
  createOutfitEdge,
  createOutfitInputNode,
  createOutfitWorkNode,
  deleteOutfitEdge,
  deleteOutfitNode,
  getOutfitPromptDefaults,
  patchOutfitNode,
  runOutfitNode,
  setOutfitClipOrder,
  setOutfitCut,
} from '../api/client';
import type { OutfitNode, OutfitProject, OutfitPromptDefaults, OutfitResetEntry, OutfitSlot } from '../api/types';
import { useConfirm } from '../dashboard/ConfirmDialog';
import { errorText } from '../products/format';
import { AddNodePalette } from './AddNodePalette';
import { CutPicker } from './CutPicker';
import {
  canConnect,
  describeReset,
  durationOf,
  fpsOf,
  frameSourceVideo,
  inputEdges,
  mediaKey,
  mediaRequests,
  nodeById,
  nodeNames,
  previewLines,
  previewReset,
  stepNumbers,
  type ResetAction,
} from './graph';
import { arrangeGraph, type NodeSize } from './layout';
import { OutfitCanvasContext, OutfitNodeCard, type OutfitCanvasState, type OutfitNodeActions } from './OutfitNode';
import { PromptPanel } from './PromptPanel';
import { useOutfitGraph, useOutfitMedia, type XY } from './useOutfitGraph';

const STALE_ACCEPT_HELP =
  'Biến thể này được tạo từ đầu vào cũ, nên server không cho chọn (để video ghép không lẫn bước cũ). Hãy Chạy lại node từ lựa chọn hiện tại.';

const RESET_INTRO = 'Thao tác này sẽ xoá những gì đã làm ở các node sau (lịch sử job vẫn giữ):';

function confirmText(intro: string, lines: readonly string[]): string {
  return lines.length === 0 ? intro : `${intro}\n• ${lines.join('\n• ')}`;
}

/** Closes an overlay on Escape. */
function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: { key: string }) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
}

/**
 * Several deletes in a row: what the ones that went through reset rides on the error of the one
 * that failed, so the notice still says it.
 */
async function eachReset(ids: readonly string[], send: (id: string) => Promise<{ reset: OutfitResetEntry[] }>): Promise<OutfitResetEntry[]> {
  const reset: OutfitResetEntry[] = [];
  for (const id of ids) {
    try {
      reset.push(...(await send(id)).reset);
    } catch (err) {
      throw Object.assign(err as object, { partialReset: reset });
    }
  }
  return reset;
}

/** A wire: a bezier line, the clip number on a join's clip, and "Gỡ dây" once selected. */
function OutfitEdgeLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, selected, data }: EdgeProps) {
  const ctx = useContext(OutfitCanvasContext);
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const clip = (data as { clip?: number } | undefined)?.clip;
  return (
    <>
      <BaseEdge id={id} path={path} style={{ ...style, stroke: selected ? '#c0c1ff' : '#64748b', strokeWidth: selected ? 3 : 2 }} />
      {(clip !== undefined || selected) && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-auto absolute flex items-center gap-1"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {clip !== undefined && (
              <span className="rounded bg-surface-layer-3 px-1.5 py-0.5 font-mono text-[10px] text-text-primary">clip {clip}</span>
            )}
            {selected && ctx && (
              <button type="button" className="btn btn-danger min-h-0 px-1.5 py-0.5 text-[10px]" disabled={ctx.busy} onClick={() => ctx.actions.disconnect([id])}>
                Gỡ dây
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { outfit: OutfitNodeCard };
const edgeTypes = { outfit: OutfitEdgeLine };

function toFlowNodes(project: OutfitProject, positions: Readonly<Record<string, XY>>, previous: readonly Node[]): Node[] {
  const old = new Map(previous.map((n) => [n.id, n]));
  return project.nodes.map((n) => {
    const o = old.get(n.id);
    // A node being dragged stays under the pointer; otherwise the saved (or just dropped) place.
    const position = o?.dragging ? o.position : (positions[n.id] ?? { x: n.x, y: n.y });
    return { ...o, id: n.id, type: 'outfit', position, data: o?.data ?? {} };
  });
}

function toFlowEdges(project: OutfitProject, previous: readonly Edge[]): Edge[] {
  const selected = new Set(previous.filter((e) => e.selected).map((e) => e.id));
  return project.edges.map((e) => ({
    id: e.id,
    source: e.source_id,
    target: e.target_id,
    sourceHandle: 'out',
    targetHandle: e.slot,
    type: 'outfit',
    selected: selected.has(e.id),
    data: e.slot === 'clip' ? { clip: e.position + 1 } : {},
  }));
}

interface BoardProps {
  state: OutfitCanvasState;
  positions: Readonly<Record<string, XY>>;
  onMove: (moves: Array<{ id: string } & XY>) => void;
  onConnect: (sourceId: string, targetId: string, slot: OutfitSlot) => void;
  onRemoveNodes: (ids: string[]) => void;
  onAddWork: Parameters<typeof AddNodePalette>[0]['onAddWork'];
  onAddInput: Parameters<typeof AddNodePalette>[0]['onAddInput'];
  onHint: (text: string) => void;
  /** Saves the positions "Sắp xếp lại" chose. */
  onArrange: (moves: Array<{ id: string } & XY>) => void;
  /** True while those positions are being saved: nodes cannot be dragged meanwhile. */
  arranging: boolean;
  /** True while any position (a drop or an arrangement) is being saved. */
  savingPositions: boolean;
  /** Off while an action runs or an overlay is open: a Delete there is not meant for the canvas. */
  keysActive: boolean;
}

const FIT_VIEW = { padding: 0.15 };

/** The React Flow canvas, controlled from the polled graph; changes go to the server, never only to the screen. */
function Board({ state, positions, onMove, onConnect, onRemoveNodes, onAddWork, onAddInput, onHint, onArrange, arranging, savingPositions, keysActive }: BoardProps) {
  const { project } = state;
  const { fitView } = useReactFlow();
  const [nodes, setNodes] = useState<Node[]>(() => toFlowNodes(project, positions, []));
  const [edges, setEdges] = useState<Edge[]>(() => toFlowEdges(project, []));
  const [fitPending, setFitPending] = useState(false);

  useEffect(() => setNodes((prev) => toFlowNodes(project, positions, prev)), [project, positions]);
  useEffect(() => setEdges((prev) => toFlowEdges(project, prev)), [project]);
  // After the commit that moved the nodes, so React Flow already holds the new positions.
  useEffect(() => {
    if (!fitPending) return;
    setFitPending(false);
    void fitView(FIT_VIEW);
  }, [fitPending, fitView]);

  /** Lays the graph out left to right with the cards' measured sizes, shows it, saves the moves. */
  const arrange = () => {
    const sizes = new Map<string, NodeSize>();
    for (const n of nodes) {
      if (n.measured?.width && n.measured.height) sizes.set(n.id, { width: n.measured.width, height: n.measured.height });
    }
    const at = arrangeGraph(project, sizes);
    const moves = [...at]
      .map(([id, xy]) => ({ id, ...xy }))
      .filter((m) => {
        const before = positions[m.id] ?? nodeById(project, m.id);
        return before !== undefined && (before.x !== m.x || before.y !== m.y);
      });
    setNodes((prev) => prev.map((n) => (at.has(n.id) ? { ...n, position: at.get(n.id)! } : n)));
    setFitPending(true);
    if (moves.length > 0) onArrange(moves);
  };

  // Removals never reach these: `onBeforeDelete` sends them to the server and refuses the local delete.
  const onNodesChange = useCallback((changes: NodeChange[]) => setNodes((prev) => applyNodeChanges(changes, prev)), []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => setEdges((prev) => applyEdgeChanges(changes, prev)), []);

  const isValidConnection = useCallback(
    (c: Connection | Edge) => canConnect(project, c.source, c.target, c.targetHandle) === null,
    [project],
  );

  const onConnectEnd = useCallback<OnConnectEnd>(
    (_event, s) => {
      // A wire dropped on a slot that refuses it: say why instead of silently not drawing it.
      if (s.isValid !== false || !s.fromNode || !s.toNode || !s.fromHandle || !s.toHandle) return;
      const fromSource = s.fromHandle.type === 'source';
      const reason = fromSource
        ? canConnect(project, s.fromNode.id, s.toNode.id, s.toHandle.id)
        : canConnect(project, s.toNode.id, s.fromNode.id, s.fromHandle.id);
      if (reason) onHint(reason);
    },
    [project, onHint],
  );

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      isValidConnection={isValidConnection}
      onConnect={(c) => {
        // `isValidConnection` lets only a real slot of the target through.
        if (c.targetHandle) onConnect(c.source, c.target, c.targetHandle as OutfitSlot);
      }}
      onConnectEnd={onConnectEnd}
      onNodeDragStop={(_e, _node, dragged) => {
        const moves = dragged
          .map((n) => ({ id: n.id, x: Math.round(n.position.x), y: Math.round(n.position.y) }))
          .filter((m) => {
            // Against where it stood before this drag: a drop not yet saved counts, not only the server's place.
            const before = positions[m.id] ?? nodeById(project, m.id);
            return before !== undefined && (before.x !== m.x || before.y !== m.y);
          });
        if (moves.length > 0) onMove(moves);
      }}
      onBeforeDelete={async ({ nodes: gone, edges: cut }) => {
        if (gone.length > 0) onRemoveNodes(gone.map((n) => n.id));
        else if (cut.length > 0) state.actions.disconnect(cut.map((e) => e.id));
        return false;
      }}
      deleteKeyCode={keysActive ? ['Backspace', 'Delete'] : null}
      nodesConnectable={!state.busy}
      // A drop saved while the arrangement is still saving could land before or after it.
      nodesDraggable={!arranging}
      connectionRadius={32}
      minZoom={0.1}
      fitView
      // Room above the top row for the palette.
      fitViewOptions={FIT_VIEW}
      colorMode="dark"
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="#334155" />
      <Controls />
      <MiniMap pannable zoomable />
      <Panel position="top-center" className="flex flex-wrap items-center justify-center gap-2">
        <AddNodePalette busy={state.busy} onAddWork={onAddWork} onAddInput={onAddInput} />
        <button
          type="button"
          className="btn min-h-0 rounded-full bg-surface-layer-2/95 px-3 py-1 text-[11px] text-text-secondary shadow-lg ring-1 ring-border-prominent hover:bg-surface-layer-3 hover:text-text-primary"
          disabled={state.busy || savingPositions || project.nodes.length === 0}
          title="Xếp các node từ trái sang phải theo thứ tự chạy (chỉ đổi vị trí, không xoá kết quả)"
          onClick={arrange}
        >
          {arranging ? 'Đang sắp xếp…' : 'Sắp xếp lại'}
        </button>
      </Panel>
    </ReactFlow>
  );
}

/** The cut picker of a frame node, over the canvas: it does not fit on a card. */
function CutPanel({ node, state, onClose }: { node: OutfitNode; state: OutfitCanvasState; onClose: () => void }) {
  useEscape(onClose);
  const video = frameSourceVideo(state.project, node);
  const duration = durationOf(video);
  const name = state.names.get(node.id) ?? '';
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-label={`Điểm cắt của ${name}`} className="card flex max-h-full w-full max-w-sm flex-col gap-3 overflow-y-auto">
        <h3 className="card-title">Điểm cắt: {name}</h3>
        {video && duration !== null ? (
          <CutPicker
            key={video.id}
            url={state.media[mediaKey({ kind: 'outfit_job', id: video.id })]}
            duration={duration}
            fps={fpsOf(video)}
            cut={node.cut_seconds}
            last={false}
            busy={state.busy}
            onSetCut={(seconds) => {
              onClose();
              state.actions.setCut(node, seconds);
            }}
          />
        ) : (
          <p className="text-xs text-text-muted">Node này chưa có video để cắt.</p>
        )}
        <button type="button" autoFocus className="btn btn-ghost self-end text-xs" onClick={onClose}>
          Đóng
        </button>
      </div>
    </div>
  );
}

/** `#/outfit/<id>`: the project graph on a canvas, with its notices and the cut picker. */
export function OutfitCanvas({ projectId }: { projectId: string }) {
  const { project, error, notFound, reload, positions, move } = useOutfitGraph(projectId);
  const media = useOutfitMedia(project ? mediaRequests(project) : []);
  const { ask, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<OutfitPromptDefaults | null>(null);
  const [cutNodeId, setCutNodeId] = useState<string | null>(null);
  const [promptNodeId, setPromptNodeId] = useState<string | null>(null);
  const [arranging, setArranging] = useState(false);
  const [savingMoves, setSavingMoves] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getOutfitPromptDefaults()
      .then((d) => {
        if (!cancelled) setDefaults(d);
      })
      .catch(() => {
        // "Prompt mặc định" stays disabled and says why.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const names = useMemo(() => (project ? nodeNames(project) : new Map<string, string>()), [project]);
  const steps = useMemo(() => (project ? stepNumbers(project) : new Map<string, number>()), [project]);

  /**
   * Asks first when there is something to confirm (cancelling sends nothing), then sends the
   * action, says what the server reset, and reloads. Buttons come back only with the graph the
   * action produced.
   */
  // One action at a time, also for the ways in that have no button to disable (a dropped
  // wire, the Delete key, a picked file): a second one is ignored while the first runs.
  const inFlight = useRef(false);
  const perform = useCallback(
    async (send: () => Promise<readonly OutfitResetEntry[] | void>, confirm: string | null = null): Promise<string | null> => {
      if (inFlight.current) return 'Đang chạy một thao tác khác.';
      inFlight.current = true;
      try {
        if (confirm !== null && !(await ask(confirm))) return 'Đã huỷ.';
        const before = names;
        setBusy(true);
        setActionError(null);
        setNotice(null);
        try {
          const reset = await send();
          setNotice(reset ? describeReset(reset, before) : null);
          return null;
        } catch (err) {
          const partial = (err as { partialReset?: OutfitResetEntry[] }).partialReset;
          if (partial) setNotice(describeReset(partial, before));
          const stale = (err as { status?: unknown }).status === 409 && /đầu vào cũ/.test((err as Error).message);
          const text = stale ? `${errorText(err)} ${STALE_ACCEPT_HELP}` : errorText(err);
          setActionError(text);
          return text;
        } finally {
          await reload();
          setBusy(false);
        }
      } finally {
        inFlight.current = false;
      }
    },
    [ask, names, reload],
  );

  if (!project) {
    return (
      <div className="card text-sm">
        <a href="#/outfit" className="text-primary hover:underline">
          ← Danh sách dự án
        </a>
        <p className={`mt-2 ${error ? 'text-status-error-text' : 'text-text-muted'}`} role={error ? 'alert' : undefined}>
          {notFound ? 'Không có dự án này.' : (error ?? 'Đang tải…')}
        </p>
      </div>
    );
  }

  const resetLines = (action: ResetAction): string[] => previewLines(project, previewReset(project, action));

  /** The confirm text of a resetting action, or null when it resets nothing. */
  const resetConfirm = (action: ResetAction): string | null => {
    const lines = resetLines(action);
    return lines.length === 0 ? null : confirmText(RESET_INTRO, lines);
  };

  const removeNodes = (ids: string[]) => {
    const lines = [...new Set(ids.flatMap((id) => resetLines({ kind: 'delete', nodeId: id })))];
    const which = ids.map((id) => `“${names.get(id) ?? id}”`).join(', ');
    const intro = `Xoá node ${which} cùng các job và file của nó?`;
    void perform(() => eachReset(ids, deleteOutfitNode), confirmText(lines.length > 0 ? `${intro} Các node sau sẽ bị xoá kết quả (lịch sử job vẫn giữ):` : intro, lines));
  };

  const actions: OutfitNodeActions = {
    run: (node) => void perform(async () => (await runOutfitNode(node.id)).reset),
    accept: (job) => void perform(async () => (await acceptOutfitJob(job.id)).reset, resetConfirm({ kind: 'accept', job })),
    cancel: (job) => void perform(async () => void (await cancelOutfitJob(job.id))),
    openPrompt: (node) => setPromptNodeId(node.id),
    setTransition: (node, transition) => void perform(async () => (await patchOutfitNode(node.id, { transition })).reset),
    moveClip: (node, index, delta) => {
      const ids = inputEdges(project, node.id, 'clip').map((e) => e.id);
      const [moved] = ids.splice(index, 1);
      ids.splice(index + delta, 0, moved!);
      void perform(async () => (await setOutfitClipOrder(node.id, ids)).reset, resetConfirm({ kind: 'reorder', nodeId: node.id }));
    },
    openCut: (node) => setCutNodeId(node.id),
    setCut: (node, seconds) =>
      void perform(async () => (await setOutfitCut(node.id, seconds)).reset, resetConfirm({ kind: 'cut', nodeId: node.id, seconds })),
    remove: (node) => removeNodes([node.id]),
    disconnect: (edgeIds) => {
      const lines = [...new Set(edgeIds.flatMap((edgeId) => resetLines({ kind: 'disconnect', edgeId })))];
      void perform(() => eachReset(edgeIds, deleteOutfitEdge), lines.length === 0 ? null : confirmText(RESET_INTRO, lines));
    },
  };

  /**
   * Saves dropped or arranged positions. While an arrangement saves, the canvas counts as busy (a
   * node deleted meanwhile would fail its save), and nodes cannot be dragged.
   */
  const savePositions = (moves: Array<{ id: string } & XY>, arrangement: boolean) => {
    setSavingMoves((c) => c + 1);
    if (arrangement) {
      setArranging(true);
      setActionError(null);
    }
    void move(moves)
      .then(
        (err) => {
          if (err) setActionError(err);
        },
        (err: unknown) => setActionError(`Không lưu được vị trí: ${errorText(err)}`),
      )
      .finally(() => {
        setSavingMoves((c) => c - 1);
        if (arrangement) setArranging(false);
      });
  };

  const state: OutfitCanvasState = { project, media, busy: busy || arranging, names, steps, actions };
  const cutNode = cutNodeId ? nodeById(project, cutNodeId) : undefined;
  const promptNode = promptNodeId ? nodeById(project, promptNodeId) : undefined;

  return (
    <OutfitCanvasContext.Provider value={state}>
      <div className="flex flex-col gap-3">
        <section className="card flex flex-col gap-2">
          <a href="#/outfit" className="text-xs text-primary hover:underline">
            ← Danh sách dự án
          </a>
          <h2 className="card-title">{project.name}</h2>
          <p className="text-xs text-text-muted">
            {project.nodes.length} node · video {project.video_seconds} s {project.video_size} · ảnh: {project.image_provider} · video:{' '}
            {project.video_provider}. Kéo từ chấm bên phải của một node vào một ô bên trái của node khác để nối; chọn dây hoặc node rồi bấm
            Delete để gỡ. Chỉ nút “Chạy” mới tạo job tốn phí.
          </p>
          {error && <p className="text-xs text-status-warning-text">Không tải lại được dự án: {error}</p>}
          {notice && (
            <p data-testid="reset-notice" className="text-xs text-status-warning-text">
              {notice}
            </p>
          )}
          {actionError && (
            <p role="alert" data-testid="action-error" className="text-xs text-status-error-text">
              {actionError}
            </p>
          )}
        </section>
        <div data-testid="outfit-canvas" className="h-[75vh] min-h-[480px] overflow-hidden rounded-xl bg-surface-base ring-1 ring-border-prominent">
          <ReactFlowProvider>
            <Board
              state={state}
              positions={positions}
              onMove={(moves) => savePositions(moves, false)}
              onConnect={(source, target, slot) =>
                void perform(
                  async () => (await createOutfitEdge(project.id, { source_id: source, target_id: target, slot })).reset,
                  resetConfirm({ kind: 'connect', targetId: target }),
                )
              }
              onRemoveNodes={removeNodes}
              onAddWork={(type, at) => void perform(async () => (await createOutfitWorkNode(project.id, { type, ...at })).reset)}
              onAddInput={(type, at, file) => void perform(async () => (await createOutfitInputNode(project.id, { type, ...at, file })).reset)}
              onHint={(text) => {
                setNotice(null);
                setActionError(text);
              }}
              onArrange={(moves) => savePositions(moves, true)}
              arranging={arranging}
              savingPositions={savingMoves > 0}
              keysActive={!busy && !arranging && !cutNode && !promptNode && dialog === null}
            />
          </ReactFlowProvider>
        </div>
        {cutNode && <CutPanel node={cutNode} state={state} onClose={() => setCutNodeId(null)} />}
        {promptNode && (
          <PromptPanel
            key={promptNode.id}
            project={project}
            node={promptNode}
            name={names.get(promptNode.id) ?? ''}
            defaults={defaults}
            busy={busy}
            onSave={(prompt) => perform(async () => (await patchOutfitNode(promptNode.id, { prompt })).reset)}
            onClose={() => setPromptNodeId(null)}
          />
        )}
        {dialog}
      </div>
    </OutfitCanvasContext.Provider>
  );
}
