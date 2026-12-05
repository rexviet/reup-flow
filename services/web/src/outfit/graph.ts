import type {
  OutfitEdge,
  OutfitInputNodeType,
  OutfitJob,
  OutfitJobState,
  OutfitMediaRequest,
  OutfitNode,
  OutfitNodeType,
  OutfitProject,
  OutfitPromptName,
  OutfitResetEntry,
  OutfitSlot,
  OutfitWorkNodeType,
} from '../api/types';

/**
 * What the canvas derives from a project graph: which wires are allowed, what a node's inputs
 * are now, why Run is not possible yet, which variants were built from inputs that no longer
 * stand, and what an action would reset. The server enforces every rule
 * (services/downloader/src/outfit/outfit-graph.ts); these only decide what the canvas draws,
 * enables and warns about first.
 */

export const OUTFIT_POLL_MS = 3000;
/** The frame rate muse.ai's videos come at; a video's own `fps` wins when ffprobe measured one. */
export const DEFAULT_FPS = 24;

export const INPUT_NODE_TYPES: readonly OutfitInputNodeType[] = ['character', 'outfit', 'background'];
export const WORK_NODE_TYPES: readonly OutfitWorkNodeType[] = ['image', 'video', 'frame', 'concat'];
export const isInputType = (t: OutfitNodeType): t is OutfitInputNodeType => (INPUT_NODE_TYPES as readonly string[]).includes(t);
/** Node types with a Run button; a frame node runs by its cut. */
export const isRunnableType = (t: OutfitNodeType): boolean => t === 'image' || t === 'video' || t === 'concat';

export const NODE_LABELS: Record<OutfitNodeType, string> = {
  character: 'Ảnh nhân vật',
  outfit: 'Ảnh outfit',
  background: 'Ảnh background',
  image: 'Gen ảnh',
  video: 'Gen video',
  frame: 'Cắt frame',
  concat: 'Ghép video',
};

export const SLOT_LABELS: Record<OutfitSlot, string> = {
  subject: 'Nhân vật / frame',
  outfit: 'Outfit',
  background: 'Background',
  image: 'Ảnh',
  video: 'Video',
  clip: 'Clip',
};

interface SlotRule {
  slot: OutfitSlot;
  from: readonly OutfitNodeType[];
  /** Edges needed before the node can run. */
  min: number;
  max: number;
}

/** Input slots per node type, in the order the provider gets them; input nodes have none. */
export const SLOT_RULES: Record<OutfitNodeType, readonly SlotRule[]> = {
  character: [],
  outfit: [],
  background: [],
  image: [
    { slot: 'subject', from: ['character', 'frame', 'image'], min: 1, max: 1 },
    { slot: 'outfit', from: ['outfit'], min: 0, max: 1 },
    { slot: 'background', from: ['background'], min: 0, max: 1 },
  ],
  video: [{ slot: 'image', from: ['image'], min: 1, max: 1 }],
  frame: [{ slot: 'video', from: ['video'], min: 1, max: 1 }],
  concat: [{ slot: 'clip', from: ['frame', 'video'], min: 2, max: 100 }],
};

export const isOpen = (state: OutfitJobState) => state === 'pending' || state === 'running';

export const JOB_STATE_LABELS: Record<OutfitJobState, string> = {
  pending: 'Đang chờ worker',
  running: 'Đang chạy',
  done: 'Xong',
  failed: 'Lỗi',
  cancelled: 'Đã huỷ',
};

export const hasOpenJob = (p: OutfitProject): boolean => p.jobs.some((j) => isOpen(j.state));

export const nodeById = (p: OutfitProject, id: string): OutfitNode | undefined => p.nodes.find((n) => n.id === id);

/** A node's jobs, newest first (the order the server lists them in). */
export const jobsOf = (p: OutfitProject, nodeId: string): OutfitJob[] => p.jobs.filter((j) => j.node_id === nodeId);

/** The edges into one slot of a node, in clip order. */
export function inputEdges(p: OutfitProject, nodeId: string, slot: OutfitSlot): OutfitEdge[] {
  return p.edges.filter((e) => e.target_id === nodeId && e.slot === slot).sort((a, b) => a.position - b.position);
}

function sourceOf(p: OutfitProject, nodeId: string, slot: OutfitSlot): OutfitNode | null {
  const [edge] = inputEdges(p, nodeId, slot);
  return edge ? (nodeById(p, edge.source_id) ?? null) : null;
}

/** The done job a work node passes on (a frame node: the frame of its current cut). */
export function outputJob(p: OutfitProject, node: OutfitNode): OutfitJob | null {
  if (node.output_job_id === null) return null;
  const job = p.jobs.find((j) => j.id === node.output_job_id);
  return job && job.node_id === node.id && job.state === 'done' ? job : null;
}

/** Every node reachable from `starts` along the wires, the starts themselves excluded. */
export function descendants(p: OutfitProject, starts: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const e of p.edges) {
      if (e.source_id === id && !seen.has(e.target_id)) {
        seen.add(e.target_id);
        queue.push(e.target_id);
      }
    }
  }
  for (const s of starts) seen.delete(s);
  return seen;
}

/** Why `source` cannot be wired into `slot` of `target`, or null when it can (the server's rules). */
export function canConnect(p: OutfitProject, sourceId: string, targetId: string, slot: string | null | undefined): string | null {
  const source = nodeById(p, sourceId);
  const target = nodeById(p, targetId);
  if (!source || !target) return 'Không có node này trong dự án.';
  if (sourceId === targetId) return 'Một node không nối được vào chính nó.';
  const rule = SLOT_RULES[target.type].find((r) => r.slot === slot);
  if (!rule) return `Node ${NODE_LABELS[target.type]} không có ô này.`;
  if (!rule.from.includes(source.type)) {
    return `Ô "${SLOT_LABELS[rule.slot]}" nhận ${rule.from.map((t) => NODE_LABELS[t]).join(' hoặc ')}, không nhận ${NODE_LABELS[source.type]}.`;
  }
  const taken = inputEdges(p, targetId, rule.slot);
  if (taken.some((e) => e.source_id === sourceId)) return 'Hai node này đã được nối vào ô này rồi.';
  if (taken.length >= rule.max) return `Ô "${SLOT_LABELS[rule.slot]}" đã có dây nối; hãy gỡ dây cũ trước.`;
  if (descendants(p, [targetId]).has(sourceId)) return 'Dây nối này tạo thành một vòng lặp.';
  return null;
}

/** START when a `Gen ảnh` node starts from the character, SWAP from a frame or image; null when unwired. */
export function modeOf(p: OutfitProject, node: OutfitNode): 'START' | 'SWAP' | null {
  if (node.type !== 'image') return null;
  const subject = sourceOf(p, node.id, 'subject');
  if (!subject) return null;
  return subject.type === 'character' ? 'START' : 'SWAP';
}

/** The default prompt for a node's current wiring (default-prompts.ts `defaultPromptName`). */
export function defaultPromptName(p: OutfitProject, node: OutfitNode): OutfitPromptName | null {
  const projectHasBackground = p.nodes.some((n) => n.type === 'background');
  if (node.type === 'video') return projectHasBackground ? 'dance_bg' : 'dance';
  if (node.type !== 'image') return null;
  if (sourceOf(p, node.id, 'subject')?.type === 'character') {
    const base = inputEdges(p, node.id, 'outfit').length > 0 ? 'start' : 'start_original';
    return inputEdges(p, node.id, 'background').length > 0 ? `${base}_bg` : base;
  }
  return projectHasBackground ? 'swap_bg' : 'swap';
}

// ---- what a node's inputs are now ----

type Resolved<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * What flows out of a node, named the way a frozen storage key names it: `upload:<node>` for an
 * input node's image, `job:<id>` for a work node's chosen output; null when it has none yet.
 */
function outputRef(p: OutfitProject, node: OutfitNode): string | null {
  if (isInputType(node.type)) return `upload:${node.id}`;
  const job = outputJob(p, node);
  return job ? `job:${job.id}` : null;
}

/** The node or job a storage key came from: `outfit/<p>/uploads/<node>.<ext>` or `outfit/<p>/<job>/<x>/output.<ext>`. */
export function keyRef(key: string | undefined): string | null {
  const upload = /^outfit\/[^/]+\/uploads\/([^/.]+)\.\w+$/.exec(key ?? '');
  if (upload) return `upload:${upload[1]}`;
  const output = /^outfit\/[^/]+\/([^/]+)\/[^/]+\/output\.\w+$/.exec(key ?? '');
  return output ? `job:${output[1]}` : null;
}

function noOutput(source: OutfitNode): string {
  return source.type === 'frame'
    ? `Node ${NODE_LABELS.frame} nguồn chưa có frame ở điểm cắt.`
    : `Node ${NODE_LABELS[source.type]} nguồn chưa có kết quả được chọn.`;
}

function slotRef(p: OutfitProject, node: OutfitNode, slot: OutfitSlot): Resolved<string> {
  const source = sourceOf(p, node.id, slot);
  if (!source) return { ok: false, reason: `Chưa nối ô "${SLOT_LABELS[slot]}".` };
  const ref = outputRef(p, source);
  return ref ? { ok: true, value: ref } : { ok: false, reason: noOutput(source) };
}

/** An image node's inputs `[subject, outfit?, background?]`, a video node's `[image]`, as refs. */
function fileInputs(p: OutfitProject, node: OutfitNode): Resolved<string[]> {
  const refs: string[] = [];
  for (const rule of SLOT_RULES[node.type]) {
    if (rule.min === 0 && inputEdges(p, node.id, rule.slot).length === 0) continue;
    const ref = slotRef(p, node, rule.slot);
    if (!ref.ok) return ref;
    refs.push(ref.value);
  }
  return { ok: true, value: refs };
}

interface ClipRef {
  video: string;
  cut: number | null;
}

/** A join's clips now: a frame node gives its source video cut at its cut, a video node the whole video. */
function clipRefs(p: OutfitProject, node: OutfitNode): Resolved<ClipRef[]> {
  const edges = inputEdges(p, node.id, 'clip');
  if (edges.length < 2) return { ok: false, reason: 'Node Ghép video cần ít nhất 2 clip.' };
  const clips: ClipRef[] = [];
  for (const [i, edge] of edges.entries()) {
    const source = nodeById(p, edge.source_id);
    if (!source) return { ok: false, reason: `Clip ${i + 1}: không có node nguồn.` };
    if (source.type === 'frame') {
      const video = slotRef(p, source, 'video');
      if (!video.ok) return { ok: false, reason: `Clip ${i + 1}: ${video.reason}` };
      if (!outputJob(p, source) || source.cut_seconds === null) return { ok: false, reason: `Clip ${i + 1}: ${noOutput(source)}` };
      clips.push({ video: video.value, cut: source.cut_seconds });
    } else {
      const ref = outputRef(p, source);
      if (!ref) return { ok: false, reason: `Clip ${i + 1}: ${noOutput(source)}` };
      clips.push({ video: ref, cut: null });
    }
  }
  return { ok: true, value: clips };
}

/** Why Run is not possible on this node now, or null when it is (the server's 409 reasons). */
export function missingInputs(p: OutfitProject, node: OutfitNode): string | null {
  if (!isRunnableType(node.type)) return `Node ${NODE_LABELS[node.type]} không chạy được.`;
  if (jobsOf(p, node.id).some((j) => isOpen(j.state))) return 'Node này đang có một job chờ hoặc đang chạy.';
  if (node.type === 'concat') {
    const clips = clipRefs(p, node);
    if (!clips.ok) return clips.reason;
    return node.transition === null ? 'Chọn kiểu chuyển cảnh trước khi ghép.' : null;
  }
  if (!node.prompt?.trim()) return 'Node này chưa có prompt.';
  const inputs = fileInputs(p, node);
  return inputs.ok ? null : inputs.reason;
}

/**
 * True when a done variant was built from inputs that are no longer the node's inputs (an
 * upstream node chose another variant, a cut moved, a wire changed). The server refuses to
 * choose it (409), so the canvas says so first.
 */
export function isStaleVariant(p: OutfitProject, node: OutfitNode, job: OutfitJob): boolean {
  if (job.kind === 'concat') {
    const now = clipRefs(p, node);
    const frozen = job.input.clips ?? [];
    return (
      !now.ok ||
      now.value.length !== frozen.length ||
      now.value.some((c, i) => c.video !== keyRef(frozen[i]!.video_key) || c.cut !== frozen[i]!.cut_seconds)
    );
  }
  if (job.kind !== 'image' && job.kind !== 'video') return false;
  const now = fileInputs(p, node);
  const frozen = (job.input.inputs ?? []).map(keyRef);
  return !now.ok || now.value.length !== frozen.length || now.value.some((r, i) => r !== frozen[i]);
}

// ---- resets ----

export type ResetAction =
  | { kind: 'accept'; job: OutfitJob }
  | { kind: 'cut'; nodeId: string; seconds: number | null }
  | { kind: 'connect'; targetId: string }
  | { kind: 'disconnect'; edgeId: string }
  | { kind: 'reorder'; nodeId: string }
  | { kind: 'delete'; nodeId: string };

export interface ResetPreviewEntry {
  nodeId: string;
  cleared: Array<'output' | 'cut'>;
  /** Open jobs the server would cancel. */
  cancelled: number;
}

/**
 * The given nodes upstream first (a topological order). Ties go by `tie`; by default canvas
 * position (left to right, top to bottom), as the server orders a reset.
 */
export function ordered(p: OutfitProject, ids: ReadonlySet<string>, tie?: (a: string, b: string) => number): string[] {
  const place =
    tie ??
    ((a: string, b: string) => {
      const na = nodeById(p, a)!;
      const nb = nodeById(p, b)!;
      return na.x - nb.x || na.y - nb.y || (a < b ? -1 : a > b ? 1 : 0);
    });
  const indegree = new Map([...ids].map((id) => [id, 0]));
  for (const e of p.edges) if (ids.has(e.source_id) && ids.has(e.target_id)) indegree.set(e.target_id, indegree.get(e.target_id)! + 1);
  const ready = [...ids].filter((id) => indegree.get(id) === 0).sort(place);
  const out: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    out.push(id);
    for (const e of p.edges) {
      if (e.source_id !== id || !ids.has(e.target_id)) continue;
      const left = indegree.get(e.target_id)! - 1;
      indegree.set(e.target_id, left);
      if (left === 0) {
        ready.push(e.target_id);
        ready.sort(place);
      }
    }
  }
  return out;
}

/** Which nodes an action resets: the downstream-reset rule of outfit.service.ts. */
function resetTargets(p: OutfitProject, action: ResetAction): string[] {
  switch (action.kind) {
    case 'accept': {
      const node = nodeById(p, action.job.node_id);
      return !node || node.output_job_id === action.job.id ? [] : [...descendants(p, [node.id])];
    }
    case 'cut': {
      const node = nodeById(p, action.nodeId);
      if (!node) return [];
      if (action.seconds === null && node.cut_seconds === null && node.output_job_id === null) return [];
      // The same cut again only re-queues its own frame.
      if (action.seconds !== null && action.seconds === node.cut_seconds) return [];
      return [...descendants(p, [node.id])];
    }
    case 'connect':
    case 'reorder': {
      const id = action.kind === 'connect' ? action.targetId : action.nodeId;
      return [id, ...descendants(p, [id])];
    }
    case 'disconnect': {
      const edge = p.edges.find((e) => e.id === action.edgeId);
      return edge ? [edge.target_id, ...descendants(p, [edge.target_id])] : [];
    }
    case 'delete': {
      const fed = [...new Set(p.edges.filter((e) => e.source_id === action.nodeId).map((e) => e.target_id))];
      return [...fed, ...descendants(p, fed)].filter((id) => id !== action.nodeId);
    }
  }
}

/** What an action would clear, node by node, before it is sent; empty when it clears nothing. */
export function previewReset(p: OutfitProject, action: ResetAction): ResetPreviewEntry[] {
  const entries: ResetPreviewEntry[] = [];
  for (const id of ordered(p, new Set(resetTargets(p, action)))) {
    const node = nodeById(p, id)!;
    if (isInputType(node.type)) continue;
    const cleared: ResetPreviewEntry['cleared'] = [];
    if (node.output_job_id !== null) cleared.push('output');
    if (node.cut_seconds !== null) cleared.push('cut');
    const cancelled = jobsOf(p, id).filter((j) => isOpen(j.state)).length;
    if (cleared.length > 0 || cancelled > 0) entries.push({ nodeId: id, cleared, cancelled });
  }
  return entries;
}

/**
 * A readable name per node: its label, numbered left to right when the project has more than one
 * node of that type ("Gen ảnh 2").
 */
export function nodeNames(p: OutfitProject): Map<string, string> {
  const names = new Map<string, string>();
  for (const type of Object.keys(NODE_LABELS) as OutfitNodeType[]) {
    const same = p.nodes.filter((n) => n.type === type).sort((a, b) => a.x - b.x || a.y - b.y || (a.id < b.id ? -1 : 1));
    same.forEach((n, i) => names.set(n.id, same.length > 1 ? `${NODE_LABELS[type]} ${i + 1}` : NODE_LABELS[type]));
  }
  return names;
}

/**
 * Oldest first, then by id: an order no drag can change. (The server lists nodes by creation
 * time and then position, and a new project's nodes share one creation time.)
 */
export const byCreation = (a: Pick<OutfitNode, 'id' | 'created_at'>, b: Pick<OutfitNode, 'id' | 'created_at'>): number =>
  a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * "Bước 1", "Bước 2", ...: the work nodes in the order they can run, from the wires (a node
 * comes after every node it depends on), ties by `byCreation` (nodes added later come after),
 * so moving a node never renumbers anything. Input nodes get no number.
 */
export function stepNumbers(p: OutfitProject): Map<string, number> {
  const order = ordered(p, new Set(p.nodes.map((n) => n.id)), (a, b) => byCreation(nodeById(p, a)!, nodeById(p, b)!));
  const steps = new Map<string, number>();
  for (const id of order) {
    if (!isInputType(nodeById(p, id)!.type)) steps.set(id, steps.size + 1);
  }
  return steps;
}

const CLEARED_LABELS: Record<'output' | 'cut', string> = { output: 'bản đã chọn', cut: 'điểm cắt' };

/** One line per node an action would reset, for the confirm dialog. */
export function previewLines(p: OutfitProject, entries: readonly ResetPreviewEntry[]): string[] {
  const names = nodeNames(p);
  return entries.map((e) => {
    const bits = e.cleared.map((c) => CLEARED_LABELS[c]);
    if (e.cancelled > 0) bits.push(`huỷ ${e.cancelled} job đang chờ hoặc chạy`);
    return `${names.get(e.nodeId) ?? e.nodeId}: ${bits.join(', ')}`;
  });
}

/** The server's reset list as a notice after the action; `names` from the project before it. */
export function describeReset(reset: readonly OutfitResetEntry[], names: ReadonlyMap<string, string>): string | null {
  if (reset.length === 0) return null;
  const lines = reset.map((r) => {
    const bits = r.cleared.map((c) => CLEARED_LABELS[c]);
    if (r.cancelled_job_ids.length > 0) bits.push(`đã huỷ ${r.cancelled_job_ids.length} job`);
    return `${names.get(r.node_id) ?? r.node_id}: ${bits.join(', ')}`;
  });
  return `Đã xoá: ${lines.join('; ')}.`;
}

// ---- media and small helpers ----

export const mediaKey = (r: OutfitMediaRequest): string => `${r.kind}:${r.id}`;

/** Every file the canvas shows: the input nodes' images and every done job's output. */
export function mediaRequests(p: OutfitProject): OutfitMediaRequest[] {
  return [
    ...p.nodes.filter((n) => isInputType(n.type)).map((n) => ({ kind: 'outfit_upload' as const, id: n.id })),
    ...p.jobs.filter((j) => j.state === 'done').map((j) => ({ kind: 'outfit_job' as const, id: j.id })),
  ];
}

/** muse2api's dead-session error (`upstream_auth_failed`, "import fresh cookies"). */
export function needsFreshCookies(error: string | null): boolean {
  return error !== null && /upstream_auth_failed|import fresh cookies/i.test(error);
}

export function formatElapsed(fromIso: string, nowMs: number = Date.now()): string {
  const s = Math.max(0, Math.floor((nowMs - Date.parse(fromIso)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function fpsOf(job: OutfitJob | null): number {
  const fps = job?.output_meta?.fps;
  return typeof fps === 'number' && fps > 0 ? fps : DEFAULT_FPS;
}

export function durationOf(job: OutfitJob | null): number | null {
  const d = job?.output_meta?.duration;
  return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null;
}

/** The chosen video a frame node cuts, from the node wired into its `video` slot. */
export function frameSourceVideo(p: OutfitProject, node: OutfitNode): OutfitJob | null {
  const source = sourceOf(p, node.id, 'video');
  return source ? outputJob(p, source) : null;
}
