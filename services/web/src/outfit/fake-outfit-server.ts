import type {
  OutfitEdge,
  OutfitJob,
  OutfitNode,
  OutfitNodeType,
  OutfitProject,
  OutfitProjectFields,
  OutfitPromptDefaults,
  OutfitPromptName,
  OutfitResetEntry,
  OutfitSlot,
  OutfitWorkNodeType,
} from '../api/types';

/**
 * An in-memory stand-in for the downloader's outfit graph routes, behind a fake `fetch`. It keeps
 * the project's state across calls and applies the same rules as outfit.service.ts and
 * outfit-graph.ts (slot table, cycle refusal, run preconditions and the open-job 409, accept only
 * from current inputs, downstream resets, the cut's frame job), so the canvas tests exercise the
 * real client and real request shapes. The worker is the test: `finish` and `fail` settle a job.
 */

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

interface NodeRow extends OutfitNode {
  upload_key: string | null;
}

interface JobRow extends OutfitJob {
  output_key: string | null;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const OPEN = ['pending', 'running'];
const DAY = '2026-12-03T10:00:00.000Z';
const INPUT_TYPES: readonly OutfitNodeType[] = ['character', 'outfit', 'background'];

/** Each default is its own name in capitals, so a test can tell which one a node got. */
export const FAKE_PROMPT_DEFAULTS: OutfitPromptDefaults = {
  start_original: 'START_ORIGINAL',
  start_original_bg: 'START_ORIGINAL_BG',
  start: 'START',
  start_bg: 'START_BG',
  swap: 'SWAP',
  swap_bg: 'SWAP_BG',
  dance: 'DANCE',
  dance_bg: 'DANCE_BG',
};

const RULES: Record<OutfitNodeType, ReadonlyArray<{ slot: OutfitSlot; from: readonly OutfitNodeType[]; min: number; max: number }>> = {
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

export class FakeOutfitServer {
  calls: Call[] = [];
  /** The file names of each project create call, per field, in the order the form sent them. */
  uploads: Array<Record<string, string[]>> = [];
  project: OutfitProjectFields | null = null;
  nodes: NodeRow[] = [];
  edges: OutfitEdge[] = [];
  jobs: JobRow[] = [];
  private seq = 0;
  private now = Date.parse(DAY);

  private id(): string {
    this.seq += 1;
    return `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`;
  }

  private stamp(): string {
    this.now += 1000;
    return new Date(this.now).toISOString();
  }

  /** Set while seeding: a new project's nodes are inserted in one transaction, so they share one creation time. */
  private seedStamp: string | null = null;

  private addNode(type: OutfitNodeType, x: number, y: number, prompt: string | null = null): NodeRow {
    const id = this.id();
    const at = this.seedStamp ?? this.stamp();
    const node: NodeRow = {
      id,
      type,
      x,
      y,
      prompt,
      cut_seconds: null,
      transition: null,
      output_job_id: null,
      created_at: at,
      updated_at: at,
      upload_key: INPUT_TYPES.includes(type) ? `outfit/${this.project!.id}/uploads/${id}.png` : null,
    };
    this.nodes.push(node);
    return node;
  }

  private wire(source: NodeRow, target: NodeRow, slot: OutfitSlot, position = 0): OutfitEdge {
    const edge = { id: this.id(), source_id: source.id, target_id: target.id, slot, position };
    this.edges.push(edge);
    return edge;
  }

  /** A project as `POST /projects` seeds it (outfit-graph.ts `seedGraph`), without the form. */
  seed(name: string, outfits: number, hasBackground = false): OutfitProject {
    this.project = {
      id: this.id(),
      name,
      image_provider: 'muse2api',
      video_provider: 'muse2api',
      video_seconds: 8,
      video_size: '720x1280',
      created_at: DAY,
      updated_at: DAY,
    };
    this.nodes = [];
    this.edges = [];
    this.jobs = [];
    this.seedStamp = this.stamp();
    // The step grid of seedGraph: inputs on row 0, image / video / frame on rows 1-3, segment k in column k+1.
    const character = this.addNode('character', 0, 360);
    const background = hasBackground ? this.addNode('background', 0, 0) : null;
    const outfitNodes = Array.from({ length: outfits }, (_, k) => this.addNode('outfit', 360 * (k + 1), 0));
    const clips: NodeRow[] = [];
    let previousFrame: NodeRow | null = null;
    for (let k = 0; k <= outfits; k++) {
      const x = 360 * (k + 1);
      const image = this.addNode('image', x, 360, FAKE_PROMPT_DEFAULTS[k === 0 ? (background ? 'start_original_bg' : 'start_original') : hasBackground ? 'swap_bg' : 'swap']);
      if (k === 0) {
        this.wire(character, image, 'subject');
        if (background) this.wire(background, image, 'background');
      } else {
        this.wire(previousFrame!, image, 'subject');
        this.wire(outfitNodes[k - 1]!, image, 'outfit');
      }
      const video = this.addNode('video', x, 720, FAKE_PROMPT_DEFAULTS[hasBackground ? 'dance_bg' : 'dance']);
      this.wire(image, video, 'image');
      if (k < outfits) {
        previousFrame = this.addNode('frame', x, 1080);
        this.wire(video, previousFrame, 'video');
        clips.push(previousFrame);
      } else {
        clips.push(video);
      }
    }
    const concat = this.addNode('concat', 360 * (outfits + 2), 720);
    clips.forEach((c, i) => this.wire(c, concat, 'clip', i));
    this.seedStamp = null;
    return this.view();
  }

  // ---- lookups and the worker, played by the test ----

  /** The n-th node (1-based) of a type, left to right, top to bottom. */
  nodeOf(type: OutfitNodeType, n = 1): NodeRow {
    const same = this.nodes.filter((x) => x.type === type).sort((a, b) => a.x - b.x || a.y - b.y);
    const node = same[n - 1];
    if (!node) throw new Error(`no ${type} node ${n}`);
    return node;
  }

  node(id: string): NodeRow {
    const n = this.nodes.find((x) => x.id === id);
    if (!n) throw new HttpError(404, `outfit node ${id} not found`);
    return n;
  }

  job(id: string): JobRow {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) throw new HttpError(404, `outfit job ${id} not found`);
    return j;
  }

  /** The newest job of a node. */
  latest(nodeId: string): JobRow {
    const j = this.jobs.find((x) => x.node_id === nodeId);
    if (!j) throw new Error(`no job on ${nodeId}`);
    return j;
  }

  finish(id: string, meta: OutfitJob['output_meta'] = null): JobRow {
    const j = this.job(id);
    const video = j.kind === 'video' || j.kind === 'concat';
    j.state = 'done';
    j.output_key = `outfit/${j.project_id}/${j.id}/${this.id()}/output.${video ? 'mp4' : 'png'}`;
    j.output_meta = meta ?? (video ? { width: 720, height: 1280, duration: 8, fps: 24, mime: 'video/mp4' } : { width: 498, height: 885, mime: 'image/png' });
    j.updated_at = this.stamp();
    return j;
  }

  fail(id: string, error: string): JobRow {
    const j = this.job(id);
    j.state = 'failed';
    j.error = error;
    j.updated_at = this.stamp();
    return j;
  }

  /** Runs an image or video node, finishes the job and chooses it. */
  complete(node: NodeRow): JobRow {
    const job = this.finish(this.run(node.id).id);
    this.accept(job.id);
    return job;
  }

  /** Wires `source` into a slot of `target`, through the same rules as the route. */
  connect(source: NodeRow, target: NodeRow, slot: OutfitSlot) {
    return this.createEdge({ source_id: source.id, target_id: target.id, slot });
  }

  /** Removes the wire into one slot of `target`, through the same rules as the route. */
  deleteEdgeFor(target: NodeRow, slot: OutfitSlot) {
    const [edge] = this.inputs(target.id, slot);
    if (!edge) throw new Error(`no ${slot} wire into ${target.id}`);
    return this.deleteEdge(edge.id);
  }

  /** Adds a work node the way the palette does, through the same rules as the route. */
  addWork(type: OutfitWorkNodeType, x = 0, y = 0): NodeRow {
    return this.node(this.createNode({ type, x, y }).node.id);
  }

  /** Deletes a node, through the same rules as the route. */
  removeNode(node: NodeRow) {
    return this.deleteNode(node.id);
  }

  /** Cuts a frame node at `seconds` and finishes its frame job. */
  cutAndFinish(node: NodeRow, seconds = 6): JobRow {
    this.setCut(node.id, seconds);
    return this.finish(this.latest(node.id).id);
  }

  // ---- the fetch ----

  fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input), 'http://api.test');
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body instanceof FormData ? init.body : typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    this.calls.push({ method, path: url.pathname, body });
    try {
      return json(method === 'POST' && /\/(projects|nodes|edges)$/.test(url.pathname) ? 201 : 200, this.route(method, url.pathname, body));
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { message: err.message, statusCode: err.status });
      throw err;
    }
  };

  private route(method: string, path: string, body: unknown): unknown {
    const base = '/api/dashboard/outfit';
    if (method === 'POST' && path === '/api/dashboard/media-links/outfit') return this.links(body as { items: Array<{ kind: string; id: string }> });
    if (method === 'GET' && path === `${base}/prompt-defaults`) return { ...FAKE_PROMPT_DEFAULTS };
    if (method === 'POST' && path === `${base}/projects`) return this.create(body as FormData);
    if (method === 'GET' && path === `${base}/projects`) {
      const p = this.project;
      return { items: p ? [{ id: p.id, name: p.name, node_count: this.nodes.length, created_at: DAY, updated_at: DAY }] : [] };
    }
    let m = /^\/api\/dashboard\/outfit\/projects\/([^/]+)(?:\/(nodes|edges))?$/.exec(path);
    if (m) {
      if (!this.project || m[1] !== this.project.id) throw new HttpError(404, `outfit project ${m[1]} not found`);
      if (m[2] === 'nodes' && method === 'POST') return this.createNode(body);
      if (m[2] === 'edges' && method === 'POST') return this.createEdge(body as { source_id: string; target_id: string; slot: OutfitSlot });
      if (method === 'GET') return this.view();
      if (method === 'PATCH') {
        Object.assign(this.project, body);
        return { ...this.project };
      }
      if (method === 'DELETE') {
        this.project = null;
        return { deleted: true, files: 0 };
      }
    }
    m = /^\/api\/dashboard\/outfit\/nodes\/([^/]+)(?:\/(run|cut|clips))?$/.exec(path);
    if (m) {
      const id = m[1]!;
      if (m[2] === 'run' && method === 'POST') return { job: this.jobView(this.run(id)), reset: [] };
      if (m[2] === 'cut' && method === 'PUT') return this.setCut(id, (body as { seconds: number | null }).seconds);
      if (m[2] === 'clips' && method === 'PUT') return this.setClips(id, (body as { edge_ids: string[] }).edge_ids);
      if (!m[2] && method === 'PATCH') return this.patchNode(id, body as Partial<OutfitNode>);
      if (!m[2] && method === 'DELETE') return this.deleteNode(id);
    }
    m = /^\/api\/dashboard\/outfit\/edges\/([^/]+)$/.exec(path);
    if (m && method === 'DELETE') return this.deleteEdge(m[1]!);
    m = /^\/api\/dashboard\/outfit\/jobs\/([^/]+)\/(accept|cancel)$/.exec(path);
    if (m && method === 'POST') {
      if (m[2] === 'accept') return this.accept(m[1]!);
      const j = this.job(m[1]!);
      if (!OPEN.includes(j.state)) throw new HttpError(409, `Job đã ở trạng thái ${j.state}, không huỷ được.`);
      j.state = 'cancelled';
      return this.jobView(j);
    }
    throw new HttpError(404, `no route ${method} ${path}`);
  }

  private create(form: FormData) {
    const names: Record<string, string[]> = {};
    for (const [field, value] of form.entries()) (names[field] ??= []).push(typeof value === 'string' ? value : value.name);
    this.uploads.push(names);
    const outfits = names.outfits?.length ?? 0;
    if (!names.character || outfits === 0) throw new HttpError(400, 'character: exactly one image is required');
    return this.seed(String(form.get('name')), outfits, Boolean(names.background));
  }

  private links(body: { items: Array<{ kind: string; id: string }> }) {
    const expires = new Date(Date.now() + 10 * 60_000).toISOString();
    return {
      links: body.items.map((r) => {
        const available =
          r.kind === 'outfit_upload'
            ? this.nodes.some((n) => n.id === r.id && n.upload_key !== null)
            : this.jobs.some((j) => j.id === r.id && j.state === 'done');
        return { ...r, available, ...(available ? { url: `/api/dashboard/media/${r.kind}-${r.id}`, expires_at: expires } : {}) };
      }),
    };
  }

  // ---- the graph rules (outfit-graph.ts, outfit.service.ts) ----

  private inputs(nodeId: string, slot: OutfitSlot): OutfitEdge[] {
    return this.edges.filter((e) => e.target_id === nodeId && e.slot === slot).sort((a, b) => a.position - b.position);
  }

  private descendants(starts: readonly string[]): string[] {
    const seen = new Set<string>();
    const queue = [...starts];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const e of this.edges) {
        if (e.source_id === id && !seen.has(e.target_id)) {
          seen.add(e.target_id);
          queue.push(e.target_id);
        }
      }
    }
    for (const s of starts) seen.delete(s);
    return [...seen];
  }

  private openJobs(nodeId: string): JobRow[] {
    return this.jobs.filter((j) => j.node_id === nodeId && OPEN.includes(j.state));
  }

  private outputJob(node: NodeRow): JobRow | null {
    const j = node.output_job_id ? this.jobs.find((x) => x.id === node.output_job_id) : undefined;
    return j && j.state === 'done' && j.output_key ? j : null;
  }

  private outputKey(node: NodeRow): string | null {
    return INPUT_TYPES.includes(node.type) ? node.upload_key : (this.outputJob(node)?.output_key ?? null);
  }

  private sourceKey(node: NodeRow, slot: OutfitSlot): string {
    const [edge] = this.inputs(node.id, slot);
    if (!edge) throw new HttpError(409, `Node chưa được nối vào ô "${slot}".`);
    const key = this.outputKey(this.node(edge.source_id));
    if (!key) throw new HttpError(409, 'Node nguồn chưa có kết quả được chọn.');
    return key;
  }

  private fileInputs(node: NodeRow): string[] {
    return RULES[node.type].filter((r) => r.min > 0 || this.inputs(node.id, r.slot).length > 0).map((r) => this.sourceKey(node, r.slot));
  }

  private clips(node: NodeRow): Array<{ video_key: string; cut_seconds: number | null }> {
    const edges = this.inputs(node.id, 'clip');
    if (edges.length < 2) throw new HttpError(409, 'Node Ghép video cần ít nhất 2 clip.');
    return edges.map((e, i) => {
      const source = this.node(e.source_id);
      if (source.type === 'video') {
        const key = this.outputKey(source);
        if (!key) throw new HttpError(409, `Clip ${i + 1}: Node Gen video nguồn chưa có kết quả được chọn.`);
        return { video_key: key, cut_seconds: null };
      }
      if (!this.outputJob(source) || source.cut_seconds === null) throw new HttpError(409, `Clip ${i + 1}: Node Cắt frame nguồn chưa có frame ở điểm cắt.`);
      return { video_key: this.sourceKey(source, 'video'), cut_seconds: source.cut_seconds };
    });
  }

  private reset(ids: Iterable<string>): OutfitResetEntry[] {
    const entries: OutfitResetEntry[] = [];
    const set = new Set(ids);
    const ordered = this.nodes.filter((n) => set.has(n.id)).sort((a, b) => a.x - b.x || a.y - b.y);
    for (const node of ordered) {
      if (INPUT_TYPES.includes(node.type)) continue;
      const cleared: OutfitResetEntry['cleared'] = [];
      if (node.output_job_id !== null) cleared.push('output');
      if (node.cut_seconds !== null) cleared.push('cut');
      node.output_job_id = null;
      node.cut_seconds = null;
      const cancelled = this.openJobs(node.id);
      for (const j of cancelled) j.state = 'cancelled';
      if (cleared.length > 0 || cancelled.length > 0) entries.push({ node_id: node.id, cleared, cancelled_job_ids: cancelled.map((j) => j.id) });
    }
    return entries;
  }

  private resetFrom(targets: readonly string[]): OutfitResetEntry[] {
    return this.reset([...targets, ...this.descendants(targets)]);
  }

  private insert(node: NodeRow, kind: OutfitJob['kind'], input: OutfitJob['input']): JobRow {
    if (this.openJobs(node.id).length > 0) throw new HttpError(409, 'Node này đang có một job chờ hoặc đang chạy.');
    const at = this.stamp();
    const job: JobRow = {
      id: this.id(),
      project_id: this.project!.id,
      node_id: node.id,
      kind,
      provider: kind === 'image' || kind === 'video' ? 'muse2api' : null,
      input,
      state: 'pending',
      attempts: 0,
      output_meta: null,
      error: null,
      created_at: at,
      updated_at: at,
      output_key: null,
    };
    this.jobs.unshift(job);
    return job;
  }

  private createNode(body: unknown) {
    if (body instanceof FormData) {
      const file = body.get('file');
      if (!(file instanceof File)) throw new HttpError(400, 'file: an image is required');
      const node = this.addNode(String(body.get('type')) as OutfitNodeType, Number(body.get('x')), Number(body.get('y')));
      return { node: this.nodeView(node), reset: [] };
    }
    const b = body as { type: OutfitNodeType; x: number; y: number; prompt?: string };
    const hasBackground = this.nodes.some((n) => n.type === 'background');
    const prompt: OutfitPromptName | null = b.type === 'image' ? (hasBackground ? 'swap_bg' : 'swap') : b.type === 'video' ? (hasBackground ? 'dance_bg' : 'dance') : null;
    const node = this.addNode(b.type, b.x, b.y, b.prompt ?? (prompt ? FAKE_PROMPT_DEFAULTS[prompt] : null));
    return { node: this.nodeView(node), reset: [] };
  }

  private patchNode(id: string, body: Partial<OutfitNode>) {
    const node = this.node(id);
    Object.assign(node, body, { updated_at: this.stamp() });
    return { node: this.nodeView(node), reset: [] };
  }

  private deleteNode(id: string) {
    const node = this.node(id);
    if (this.openJobs(id).length > 0) {
      throw new HttpError(409, 'Node này đang có job chờ hoặc đang chạy; hãy huỷ job trước khi xoá.');
    }
    const fed = [...new Set(this.edges.filter((e) => e.source_id === id).map((e) => e.target_id))];
    const reset = this.resetFrom(fed);
    this.edges = this.edges.filter((e) => e.source_id !== id && e.target_id !== id);
    for (const target of fed) this.inputs(target, 'clip').forEach((e, i) => (e.position = i));
    this.nodes = this.nodes.filter((n) => n !== node);
    this.jobs = this.jobs.filter((j) => j.node_id !== id);
    return { deleted: true, files: 0, reset };
  }

  private createEdge(body: { source_id: string; target_id: string; slot: OutfitSlot }) {
    const source = this.nodes.find((n) => n.id === body.source_id);
    const target = this.nodes.find((n) => n.id === body.target_id);
    if (!source || !target || source === target) throw new HttpError(400, 'target_id: not a node of this project');
    const rule = RULES[target.type].find((r) => r.slot === body.slot);
    if (!rule || !rule.from.includes(source.type)) throw new HttpError(400, `source_id: the ${body.slot} input does not take ${source.type}`);
    const taken = this.inputs(target.id, body.slot);
    if (taken.some((e) => e.source_id === source.id)) throw new HttpError(409, 'Hai node này đã được nối vào ô này rồi.');
    if (taken.length >= rule.max) throw new HttpError(409, `Ô "${body.slot}" đã có dây nối; hãy gỡ dây cũ trước.`);
    if (this.descendants([target.id]).includes(source.id)) throw new HttpError(409, 'Dây nối này tạo thành một vòng lặp.');
    const edge = this.wire(source, target, body.slot, body.slot === 'clip' ? taken.length : 0);
    return { edge: { ...edge }, reset: this.resetFrom([target.id]) };
  }

  private deleteEdge(id: string) {
    const edge = this.edges.find((e) => e.id === id);
    if (!edge) throw new HttpError(404, `outfit edge ${id} not found`);
    const reset = this.resetFrom([edge.target_id]);
    this.edges = this.edges.filter((e) => e !== edge);
    this.inputs(edge.target_id, 'clip').forEach((e, i) => (e.position = i));
    return { deleted: true, reset };
  }

  private setClips(id: string, edgeIds: string[]) {
    const current = this.inputs(id, 'clip');
    if (edgeIds.length !== current.length || !current.every((e) => edgeIds.includes(e.id))) {
      throw new HttpError(400, 'edge_ids: must list every clip edge of this node exactly once');
    }
    if (current.every((e, i) => e.id === edgeIds[i])) return { edges: current.map((e) => ({ ...e })), reset: [] };
    edgeIds.forEach((eid, i) => (this.edges.find((e) => e.id === eid)!.position = i));
    return { edges: this.inputs(id, 'clip').map((e) => ({ ...e })), reset: this.resetFrom([id]) };
  }

  run(id: string): JobRow {
    const node = this.node(id);
    if (node.type === 'concat') {
      const clips = this.clips(node);
      if (node.transition === null) throw new HttpError(409, 'Node Ghép video chưa chọn kiểu chuyển cảnh.');
      return this.insert(node, 'concat', { inputs: clips.map((c) => c.video_key), clips, transition: node.transition });
    }
    if (node.type !== 'image' && node.type !== 'video') throw new HttpError(400, `node: a ${node.type} node does not run`);
    if (!node.prompt?.trim()) throw new HttpError(409, 'Node này chưa có prompt.');
    const inputs = this.fileInputs(node);
    return this.insert(node, node.type, node.type === 'image' ? { prompt: node.prompt, inputs } : { prompt: node.prompt, inputs, seconds: 8, size: '720x1280' });
  }

  accept(jobId: string) {
    const job = this.job(jobId);
    if (job.kind === 'frame') throw new HttpError(409, 'Job cắt frame không cần chọn: nó đi theo điểm cắt.');
    if (job.state !== 'done') throw new HttpError(409, `Job đang ở trạng thái ${job.state}, chưa chọn được.`);
    const node = this.node(job.node_id);
    const stale = new HttpError(409, 'Job này được tạo từ đầu vào cũ, không còn khớp với các node phía trước.');
    let now: unknown;
    try {
      now = job.kind === 'concat' ? this.clips(node) : this.fileInputs(node);
    } catch {
      throw stale;
    }
    if (JSON.stringify(now) !== JSON.stringify(job.kind === 'concat' ? job.input.clips : job.input.inputs)) throw stale;
    if (node.output_job_id === job.id) return { job: this.jobView(job), node: this.nodeView(node), reset: [] };
    const reset = this.reset(this.descendants([node.id]));
    node.output_job_id = job.id;
    return { job: this.jobView(job), node: this.nodeView(node), reset };
  }

  setCut(id: string, seconds: number | null) {
    const node = this.node(id);
    if (node.type !== 'frame') throw new HttpError(400, `node: a ${node.type} node has no cut`);
    if (seconds === null) {
      const reset = node.cut_seconds === null && node.output_job_id === null ? [] : this.reset(this.descendants([id]));
      for (const j of this.openJobs(id)) j.state = 'cancelled';
      node.cut_seconds = null;
      node.output_job_id = null;
      return { node: this.nodeView(node), frame_job: null, reset };
    }
    const [edge] = this.inputs(id, 'video');
    const video = edge ? this.outputJob(this.node(edge.source_id)) : null;
    if (!video) throw new HttpError(409, 'Node Gen video nguồn chưa có kết quả được chọn.');
    if (!(seconds > 0 && seconds < (video.output_meta?.duration ?? 0))) throw new HttpError(400, 'seconds: out of range');
    const current = node.output_job_id ? this.job(node.output_job_id) : null;
    const unchanged = seconds === node.cut_seconds;
    if (unchanged && current && ['pending', 'running', 'done'].includes(current.state)) {
      return { node: this.nodeView(node), frame_job: this.jobView(current), reset: [] };
    }
    const reset = unchanged ? [] : this.reset(this.descendants([id]));
    for (const j of this.openJobs(id)) j.state = 'cancelled';
    const frame = this.insert(node, 'frame', { inputs: [video.output_key!], seconds });
    node.cut_seconds = seconds;
    node.output_job_id = frame.id;
    return { node: this.nodeView(node), frame_job: this.jobView(frame), reset };
  }

  // ---- views ----

  private jobView(j: JobRow): OutfitJob {
    const view: Partial<JobRow> = clone(j);
    delete view.output_key;
    return view as OutfitJob;
  }

  private nodeView(n: NodeRow): OutfitNode {
    const view: Partial<NodeRow> = clone(n);
    delete view.upload_key;
    return view as OutfitNode;
  }

  view(): OutfitProject {
    return {
      ...clone(this.project!),
      // The server's order: creation time, then position, then id.
      nodes: [...this.nodes]
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.x - b.x || a.y - b.y || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)))
        .map((n) => this.nodeView(n)),
      edges: clone(this.edges),
      jobs: this.jobs.map((j) => this.jobView(j)),
    };
  }
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
