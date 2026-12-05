/**
 * The graph rules of an outfit project, as pure functions over its nodes, edges and the jobs
 * its nodes chose: which source may feed which input slot, cycles, what lies downstream, what
 * a node's inputs are now, and the chain a new project starts with. The service holds the
 * project lock and the database; nothing here does I/O.
 */
import { defaultPromptFor } from './default-prompts';

export const INPUT_NODE_TYPES = ['character', 'outfit', 'background'] as const;
export const WORK_NODE_TYPES = ['image', 'video', 'frame', 'concat'] as const;
export const NODE_TYPES = [...INPUT_NODE_TYPES, ...WORK_NODE_TYPES] as const;
export type InputNodeType = (typeof INPUT_NODE_TYPES)[number];
export type WorkNodeType = (typeof WORK_NODE_TYPES)[number];
export type NodeType = (typeof NODE_TYPES)[number];

export const SLOTS = ['subject', 'outfit', 'background', 'image', 'video', 'clip'] as const;
export type Slot = (typeof SLOTS)[number];

/** Node types a user runs (and pays for, except the join); a `frame` node runs by its cut. */
export const RUNNABLE_NODE_TYPES = ['image', 'video', 'concat'] as const;
export type RunnableNodeType = (typeof RUNNABLE_NODE_TYPES)[number];

export const isInputType = (t: string): t is InputNodeType => (INPUT_NODE_TYPES as readonly string[]).includes(t);
export const isRunnableType = (t: string): t is RunnableNodeType => (RUNNABLE_NODE_TYPES as readonly string[]).includes(t);

/** Vietnamese names of the node types, as the canvas shows them; used in 409 messages. */
export const NODE_LABELS: Record<NodeType, string> = {
  character: 'Ảnh nhân vật',
  outfit: 'Ảnh outfit',
  background: 'Ảnh background',
  image: 'Gen ảnh',
  video: 'Gen video',
  frame: 'Cắt frame',
  concat: 'Ghép video',
};

interface SlotRule {
  slot: Slot;
  from: readonly NodeType[];
  /** Edges a node needs on this slot before it can run. */
  min: number;
  /** Edges the slot takes at most. */
  max: number;
}

/** Input slots per node type; input nodes have none. The provider inputs follow this order. */
export const SLOT_RULES: Record<NodeType, readonly SlotRule[]> = {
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
  // The worker reads a job's inputs by index 0..99.
  concat: [{ slot: 'clip', from: ['frame', 'video'], min: 2, max: 100 }],
};

/** The columns of a node row the rules read. The repository's rows fit this shape. */
export interface GraphNode {
  id: string;
  type: string;
  x: number;
  y: number;
  uploadKey: string | null;
  prompt: string | null;
  cutSeconds: number | null;
  transition: string | null;
  outputJobId: string | null;
}

export interface GraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  slot: string;
  position: number;
}

export interface GraphJob {
  id: string;
  nodeId: string;
  state: string;
  outputKey: string | null;
  outputMeta: unknown;
}

/** A refused request: 400 for a malformed one, 409 for one the graph's state does not allow. */
export interface Refusal {
  status: 400 | 409;
  message: string;
}

/** One clip of a join, frozen into the job's input. `cut_seconds` null plays the whole clip. */
export interface Clip {
  video_key: string;
  cut_seconds: number | null;
}

export type Resolved<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

export const durationOf = (job: GraphJob): number | null => {
  const d = (job.outputMeta as { duration?: unknown } | null)?.duration;
  return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null;
};

/**
 * One project's graph at one moment: its nodes, edges and the jobs its nodes chose
 * (`output_job_id`). Built inside the project lock and read, not changed.
 */
export class OutfitGraph<N extends GraphNode = GraphNode> {
  readonly nodes: ReadonlyMap<string, N>;
  private readonly outputJobs: ReadonlyMap<string, GraphJob>;

  constructor(
    nodes: readonly N[],
    readonly edges: readonly GraphEdge[],
    outputJobs: readonly GraphJob[],
  ) {
    this.nodes = new Map(nodes.map((n) => [n.id, n]));
    this.outputJobs = new Map(outputJobs.map((j) => [j.id, j]));
  }

  node(id: string): N | undefined {
    return this.nodes.get(id);
  }

  /** The edges into one slot of a node, in clip order. */
  inputs(targetId: string, slot: Slot): GraphEdge[] {
    return this.edges.filter((e) => e.targetId === targetId && e.slot === slot).sort((a, b) => a.position - b.position);
  }

  get hasBackground(): boolean {
    return [...this.nodes.values()].some((n) => n.type === 'background');
  }

  /** Why the edge cannot be added, or null when it can. */
  edgeRefusal(sourceId: string, targetId: string, slot: Slot): Refusal | null {
    const source = this.nodes.get(sourceId);
    const target = this.nodes.get(targetId);
    if (!source) return { status: 400, message: 'source_id: not a node of this project' };
    if (!target) return { status: 400, message: 'target_id: not a node of this project' };
    if (sourceId === targetId) return { status: 400, message: 'target_id: a node cannot feed itself' };
    const rule = SLOT_RULES[target.type as NodeType]?.find((r) => r.slot === slot);
    if (!rule) return { status: 400, message: `slot: a ${target.type} node has no ${slot} input` };
    if (!rule.from.includes(source.type as NodeType)) {
      return { status: 400, message: `source_id: the ${slot} input takes ${rule.from.join(' or ')}, not ${source.type}` };
    }
    const taken = this.inputs(targetId, slot);
    if (taken.some((e) => e.sourceId === sourceId)) {
      return { status: 409, message: 'Hai node này đã được nối vào ô này rồi.' };
    }
    if (taken.length >= rule.max) {
      return { status: 409, message: `Ô "${slot}" của node ${NODE_LABELS[target.type as NodeType]} đã có dây nối; hãy gỡ dây cũ trước.` };
    }
    if (this.descendants([targetId]).has(sourceId)) {
      return { status: 409, message: 'Dây nối này tạo thành một vòng lặp.' };
    }
    return null;
  }

  /** Every node reachable from `starts` along the edges, the starts themselves excluded. */
  descendants(starts: readonly string[]): Set<string> {
    const seen = new Set<string>();
    const queue = [...starts];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const e of this.edges) {
        if (e.sourceId === id && !seen.has(e.targetId)) {
          seen.add(e.targetId);
          queue.push(e.targetId);
        }
      }
    }
    for (const s of starts) seen.delete(s);
    return seen;
  }

  /**
   * The given nodes upstream first (a topological order), ties broken by canvas position,
   * left to right and top to bottom, so a reset lists nodes in the order the user reads them.
   */
  ordered(ids: ReadonlySet<string>): string[] {
    const indegree = new Map<string, number>();
    for (const id of ids) indegree.set(id, 0);
    for (const e of this.edges) {
      if (ids.has(e.sourceId) && ids.has(e.targetId)) indegree.set(e.targetId, indegree.get(e.targetId)! + 1);
    }
    const byPlace = (a: string, b: string) => {
      const na = this.nodes.get(a)!;
      const nb = this.nodes.get(b)!;
      return na.x - nb.x || na.y - nb.y || (a < b ? -1 : a > b ? 1 : 0);
    };
    const ready = [...ids].filter((id) => indegree.get(id) === 0).sort(byPlace);
    const out: string[] = [];
    while (ready.length > 0) {
      const id = ready.shift()!;
      out.push(id);
      for (const e of this.edges) {
        if (e.sourceId !== id || !ids.has(e.targetId)) continue;
        const left = indegree.get(e.targetId)! - 1;
        indegree.set(e.targetId, left);
        if (left === 0) {
          ready.push(e.targetId);
          ready.sort(byPlace);
        }
      }
    }
    return out;
  }

  /** The done job a work node chose (for `frame`, the frame job of its current cut). */
  outputJob(node: GraphNode): GraphJob | null {
    const job = node.outputJobId ? this.outputJobs.get(node.outputJobId) : undefined;
    return job && job.nodeId === node.id && job.state === 'done' && job.outputKey ? job : null;
  }

  /** What flows out of a node now: an input node's upload, else its chosen job's file. */
  outputKey(node: GraphNode): string | null {
    if (isInputType(node.type)) return node.uploadKey;
    return this.outputJob(node)?.outputKey ?? null;
  }

  private sourceOf(node: GraphNode, slot: Slot): GraphNode | null {
    const [edge] = this.inputs(node.id, slot);
    return edge ? (this.nodes.get(edge.sourceId) ?? null) : null;
  }

  private sourceKey(node: GraphNode, slot: Slot): Resolved<string> {
    const source = this.sourceOf(node, slot);
    if (!source) return fail(`Node ${NODE_LABELS[node.type as NodeType]} chưa được nối vào ô "${slot}".`);
    const key = this.outputKey(source);
    if (!key) return fail(this.noOutput(source));
    return { ok: true, value: key };
  }

  private noOutput(source: GraphNode): string {
    const label = NODE_LABELS[source.type as NodeType];
    return source.type === 'frame'
      ? `Node ${label} nguồn chưa có frame ở điểm cắt.`
      : `Node ${label} nguồn chưa có kết quả được chọn.`;
  }

  /** The done video a `frame` node cuts, from the node wired into its `video` slot. */
  frameSource(node: GraphNode): Resolved<GraphJob> {
    const source = this.sourceOf(node, 'video');
    if (!source) return fail('Node Cắt frame chưa được nối với một node Gen video.');
    const job = this.outputJob(source);
    if (!job) return fail(this.noOutput(source));
    return { ok: true, value: job };
  }

  /**
   * The ordered object keys an `image` or `video` job of this node starts from now: image
   * `[subject, outfit?, background?]`, video `[image]`.
   */
  fileInputs(node: GraphNode): Resolved<string[]> {
    if (node.type === 'video') {
      const image = this.sourceKey(node, 'image');
      return image.ok ? { ok: true, value: [image.value] } : image;
    }
    if (node.type !== 'image') return fail(`Node ${NODE_LABELS[node.type as NodeType] ?? node.type} không có ảnh đầu vào.`);
    const keys: string[] = [];
    const subject = this.sourceKey(node, 'subject');
    if (!subject.ok) return subject;
    keys.push(subject.value);
    for (const slot of ['outfit', 'background'] as const) {
      if (this.inputs(node.id, slot).length === 0) continue;
      const key = this.sourceKey(node, slot);
      if (!key.ok) return key;
      keys.push(key.value);
    }
    return { ok: true, value: keys };
  }

  /**
   * The clips a join of this `concat` node is built from now, in edge order: a clip from a
   * `frame` node is its source video trimmed at the cut (once that cut's frame is done), a
   * clip from a `video` node is the whole chosen video.
   */
  clips(node: GraphNode): Resolved<Clip[]> {
    const edges = this.inputs(node.id, 'clip');
    if (edges.length < 2) return fail('Node Ghép video cần ít nhất 2 clip.');
    const clips: Clip[] = [];
    for (const [i, edge] of edges.entries()) {
      const source = this.nodes.get(edge.sourceId)!;
      if (source.type === 'frame') {
        const video = this.frameSource(source);
        if (!video.ok) return fail(`Clip ${i + 1}: ${video.reason}`);
        if (!this.outputJob(source) || source.cutSeconds === null) return fail(`Clip ${i + 1}: ${this.noOutput(source)}`);
        clips.push({ video_key: video.value.outputKey!, cut_seconds: source.cutSeconds });
      } else {
        const key = this.outputKey(source);
        if (!key) return fail(`Clip ${i + 1}: ${this.noOutput(source)}`);
        clips.push({ video_key: key, cut_seconds: null });
      }
    }
    return { ok: true, value: clips };
  }
}

// ---- the chain a new project starts with ----

export interface SeedNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  uploadKey: string | null;
  prompt: string | null;
}

export interface SeedEdge {
  sourceId: string;
  targetId: string;
  slot: Slot;
  position: number;
}

/**
 * Canvas spacing of the seeded chain, a grid read in step order: one column per segment (Gen ảnh
 * on top, Gen video in the middle, Cắt frame at the bottom), a row of inputs above it, the
 * character at the far left and the join at the far right. A card fits in one cell.
 */
export const SEED_COLUMN = 360;
export const SEED_ROW = 360;
const INPUT_ROW = 0;
const IMAGE_ROW = SEED_ROW;
const VIDEO_ROW = SEED_ROW * 2;
const FRAME_ROW = SEED_ROW * 3;

/** An uploaded image and the id of the input node that holds it. */
export interface SeedUpload {
  id: string;
  key: string;
}

/**
 * Segment 0 starts from the character in her own outfit (START_ORIGINAL, with the background
 * when there is one), then each segment k swaps outfit k onto the frame cut from segment k-1.
 * Every segment but the last gets a frame node; the join takes frames 0..N-1 and the whole
 * video N. Segment k sits in column k+1; the character (and the background above it) in column
 * 0; outfit k on the input row of column k, so its wire runs one column right and down into
 * the image of segment k.
 */
export function seedGraph(input: {
  newId: () => string;
  character: SeedUpload;
  outfits: readonly SeedUpload[];
  background: SeedUpload | null;
}): { nodes: SeedNode[]; edges: SeedEdge[] } {
  const nodes: SeedNode[] = [];
  const edges: SeedEdge[] = [];
  const hasBackground = input.background !== null;
  const upload = (type: InputNodeType, u: SeedUpload, x: number, y: number) => {
    nodes.push({ id: u.id, type, x, y, uploadKey: u.key, prompt: null });
    return u.id;
  };
  const add = (type: WorkNodeType, x: number, y: number, prompt: string | null) => {
    const id = input.newId();
    nodes.push({ id, type, x, y, uploadKey: null, prompt });
    return id;
  };
  const wire = (sourceId: string, targetId: string, slot: Slot, position = 0) =>
    edges.push({ sourceId, targetId, slot, position });

  const character = upload('character', input.character, 0, IMAGE_ROW);
  const background = input.background ? upload('background', input.background, 0, INPUT_ROW) : null;
  const outfits = input.outfits.map((o, k) => upload('outfit', o, SEED_COLUMN * (k + 1), INPUT_ROW));

  const clips: string[] = [];
  let previousFrame: string | null = null;
  const segments = outfits.length + 1;
  for (let k = 0; k < segments; k++) {
    const x = SEED_COLUMN * (k + 1);
    const prompt =
      k === 0
        ? defaultPromptFor('image', 'character', false, background !== null, hasBackground)
        : defaultPromptFor('image', 'frame', true, false, hasBackground);
    const image = add('image', x, IMAGE_ROW, prompt);
    if (k === 0) {
      wire(character, image, 'subject');
      if (background) wire(background, image, 'background');
    } else {
      wire(previousFrame!, image, 'subject');
      wire(outfits[k - 1]!, image, 'outfit');
    }
    const video = add('video', x, VIDEO_ROW, defaultPromptFor('video', null, false, false, hasBackground));
    wire(image, video, 'image');
    if (k < segments - 1) {
      previousFrame = add('frame', x, FRAME_ROW, null);
      wire(video, previousFrame, 'video');
      clips.push(previousFrame);
    } else {
      clips.push(video);
    }
  }
  const concat = add('concat', SEED_COLUMN * (segments + 1), VIDEO_ROW, null);
  clips.forEach((clip, i) => wire(clip, concat, 'clip', i));
  return { nodes, edges };
}
