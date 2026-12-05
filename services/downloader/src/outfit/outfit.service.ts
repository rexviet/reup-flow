import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import type { MediaObject, MediaReader } from '../dashboard/dashboard.media';
import { STORED_FILE_READER } from '../dashboard/stored-file-reader';
import { DB } from '../db/db.module';
import type { Executor } from '../db/executor';
import * as schema from '../db/schema';
import { STORAGE } from '../storage/storage.module';
import type { Storage } from '../storage/storage.interface';
import { defaultPromptFor, PROMPT_DEFAULTS } from './default-prompts';
import { durationOf, isInputType, isRunnableType, OutfitGraph, seedGraph, type SeedUpload } from './outfit-graph';
import {
  keyProject,
  outfitKeyExt,
  outputKey,
  sniffImage,
  sniffMp4,
  uploadKey,
  OUTFIT_CONTENT_TYPES,
  type OutfitFileExt,
} from './outfit-keys';
import * as repo from './outfit.repo';
import type { OutfitEdge, OutfitJob, OutfitNode, OutfitProject } from './outfit.repo';
import type {
  ClaimBody,
  CreateEdgeBody,
  CreateInputNodeBody,
  CreateProjectBody,
  CreateWorkNodeBody,
  OutputMeta,
  PatchNodeBody,
  PatchProjectBody,
  ProviderTaskBody,
  ResultErrorBody,
  ResultFileBody,
} from './outfit.schemas';
import { MAX_OUTFITS } from './outfit.schemas';

const log = new Logger('Outfit');

/** Video generation is slow: a provider poll can run for many minutes, and the worker heartbeats. */
export const OUTFIT_LEASE_SECONDS = 30 * 60;
export const OUTFIT_MAX_ATTEMPTS = 3;
/** A generated video is 5 to 20 MB; the joined one is a few of those. */
export const OUTFIT_RESULT_MAX_BYTES = 200 * 1024 * 1024;

/** What multer leaves on disk for one uploaded file (its `dest` storage). */
export interface UploadedFile {
  fieldname: string;
  size: number;
  path: string;
}

export interface UploadedProjectFiles {
  character?: UploadedFile[];
  outfits?: UploadedFile[];
  background?: UploadedFile[];
}

/** What a downstream reset cleared on one node, so the UI can say so. */
export interface ResetEntry {
  node_id: string;
  /** `output`: the chosen variant (or a frame node's frame); `cut`: a frame node's cut. */
  cleared: Array<'output' | 'cut'>;
  /** The node's open job, built from inputs that no longer stand, now cancelled. */
  cancelled_job_ids: string[];
}

type Graph = OutfitGraph<OutfitNode>;

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The clips frozen in a join job, read back from jsonb, as comparable tuples: jsonb reorders
 * object keys, so the objects themselves are not compared as JSON text.
 */
const clipTuples = (clips: unknown): unknown =>
  Array.isArray(clips) ? clips.map((c: { video_key?: unknown; cut_seconds?: unknown } | null) => [c?.video_key, c?.cut_seconds]) : clips;

const OPEN_JOB_MESSAGE = 'Node này đang có một job chờ hoặc đang chạy.';

export function jobView(j: OutfitJob) {
  return {
    id: j.id,
    project_id: j.projectId,
    node_id: j.nodeId,
    kind: j.kind,
    provider: j.provider,
    input: j.input,
    state: j.state,
    attempts: j.attempts,
    output_meta: j.outputMeta,
    error: j.error,
    created_at: j.createdAt.toISOString(),
    updated_at: j.updatedAt.toISOString(),
  };
}

export function nodeView(n: OutfitNode) {
  return {
    id: n.id,
    type: n.type,
    x: n.x,
    y: n.y,
    prompt: n.prompt,
    cut_seconds: n.cutSeconds,
    transition: n.transition,
    output_job_id: n.outputJobId,
    created_at: n.createdAt.toISOString(),
    updated_at: n.updatedAt.toISOString(),
  };
}

export function edgeView(e: Pick<OutfitEdge, 'id' | 'sourceId' | 'targetId' | 'slot' | 'position'>) {
  return { id: e.id, source_id: e.sourceId, target_id: e.targetId, slot: e.slot, position: e.position };
}

function projectView(p: OutfitProject) {
  return {
    id: p.id,
    name: p.name,
    image_provider: p.imageProvider,
    video_provider: p.videoProvider,
    video_seconds: p.videoSeconds,
    video_size: p.videoSize,
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

const inputKeys = (job: OutfitJob): string[] => {
  const keys = (job.input as { inputs?: unknown }).inputs;
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
};

async function readHead(path: string, bytes = 16): Promise<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * The outfit tool: projects as graphs of nodes and edges, the rules that decide what a node
 * may run and what a change resets downstream, and the worker's claim, input, result and
 * heartbeat. Every rule is enforced here, not in the UI. Only `run` queues paid work.
 */
@Injectable()
export class OutfitService {
  constructor(
    @Inject(DB) private readonly db: NodePgDatabase<typeof schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(STORAGE) private readonly storage: Storage,
    @Inject(STORED_FILE_READER) private readonly reader: MediaReader,
  ) {}

  // ---- projects ----

  /**
   * Stores the uploads under `outfit/<project>/uploads/<node>.<ext>`, then the project and its
   * first graph (see `seedGraph`) in one transaction; the files of a project that could not be
   * inserted are removed again.
   */
  async createProject(body: CreateProjectBody, files: UploadedProjectFiles) {
    const character = files.character ?? [];
    const outfits = files.outfits ?? [];
    const background = files.background ?? [];
    if (character.length !== 1) throw new BadRequestException(['character: exactly one image is required']);
    if (outfits.length < 1 || outfits.length > MAX_OUTFITS) {
      throw new BadRequestException([`outfits: between 1 and ${MAX_OUTFITS} images are required`]);
    }
    if (background.length > 1) throw new BadRequestException(['background: at most one image']);

    const id = randomUUID();
    const named: Array<{ file: UploadedFile; field: string }> = [
      { file: character[0]!, field: 'character' },
      ...outfits.map((file, i) => ({ file, field: `outfits[${i}]` })),
      ...background.map((file) => ({ file, field: 'background' })),
    ];
    const exts = await Promise.all(named.map(async (n) => sniffImage(await readHead(n.file.path))));
    const bad = named.filter((_, i) => exts[i] === null).map((n) => `${n.field}: must be a JPEG, PNG or WebP image`);
    if (bad.length > 0) throw new BadRequestException(bad);
    const uploads: SeedUpload[] = exts.map((ext) => {
      const nodeId = randomUUID();
      return { id: nodeId, key: uploadKey(id, nodeId, ext!) };
    });

    const stored: string[] = [];
    let inserted = false;
    try {
      for (const [i, n] of named.entries()) {
        // Recorded first: a put that fails half way may still leave a partial file.
        stored.push(uploads[i]!.key);
        await this.storage.put(uploads[i]!.key, createReadStream(n.file.path), n.file.size);
      }
      const graph = seedGraph({
        newId: randomUUID,
        character: uploads[0]!,
        outfits: uploads.slice(1, 1 + outfits.length),
        background: background.length === 1 ? uploads[uploads.length - 1]! : null,
      });
      await repo.insertProjectGraph(
        this.db,
        {
          id,
          name: body.name,
          imageProvider: this.env.OUTFIT_DEFAULT_IMAGE_PROVIDER,
          videoProvider: this.env.OUTFIT_DEFAULT_VIDEO_PROVIDER,
        },
        graph.nodes.map((n) => ({ ...n, projectId: id })),
        graph.edges,
      );
      inserted = true;
    } finally {
      if (!inserted) await this.removeKeys(stored);
    }
    return this.getProject(id);
  }

  async listProjects() {
    const rows = await repo.listProjects(this.db, 200);
    return {
      items: rows.map((r) => ({
        id: r.project.id,
        name: r.project.name,
        node_count: Number(r.nodes),
        created_at: r.project.createdAt.toISOString(),
        updated_at: r.project.updatedAt.toISOString(),
      })),
    };
  }

  /** The project, its nodes and edges, and every job it ran (variants, newest first). */
  async getProject(id: string) {
    const project = await repo.getProject(this.db, id);
    if (!project) throw new NotFoundException(`outfit project ${id} not found`);
    const [nodes, edges, jobs] = await Promise.all([
      repo.listNodes(this.db, id),
      repo.listEdges(this.db, id),
      repo.listJobs(this.db, id),
    ]);
    return { ...projectView(project), nodes: nodes.map(nodeView), edges: edges.map(edgeView), jobs: jobs.map(jobView) };
  }

  /** Name and providers. Jobs already queued keep the provider frozen in them. */
  async patchProject(id: string, body: PatchProjectBody) {
    const updated = await repo.updateProject(this.db, id, {
      name: body.name,
      imageProvider: body.image_provider,
      videoProvider: body.video_provider,
    });
    if (!updated) throw new NotFoundException(`outfit project ${id} not found`);
    return projectView(updated);
  }

  /** Deletes the rows, then every file the project held. A worker still on one of its jobs gets 404s. */
  async deleteProject(id: string) {
    const keys = await repo.deleteProject(this.db, id);
    if (keys === null) throw new NotFoundException(`outfit project ${id} not found`);
    await this.removeKeys(keys);
    return { deleted: true, files: keys.length };
  }

  promptDefaults() {
    return { ...PROMPT_DEFAULTS };
  }

  private async removeKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.storage.remove(key);
      } catch (err) {
        // The error type only: an SDK message can carry the endpoint and key.
        log.warn(`could not remove outfit file ${key}: ${(err as Error).name}`);
      }
    }
  }

  // ---- the graph ----

  /**
   * Runs `fn` in a transaction holding the project's row lock, so the rules below are checked
   * against a graph no other action changes in between. The edge slot key is deferred, so a
   * clash it finds surfaces at COMMIT; that is a 409 too.
   */
  private async inProject<T>(
    projectId: string,
    fn: (tx: Executor, project: OutfitProject, graph: Graph) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.transaction(async (tx) => {
        const project = await repo.lockProject(tx, projectId);
        if (!project) throw new NotFoundException(`outfit project ${projectId} not found`);
        return fn(tx, project, await this.loadGraph(tx, projectId));
      });
    } catch (err) {
      if (repo.isUniqueViolation(err)) throw new ConflictException('Thay đổi này đụng với một thay đổi khác; hãy tải lại dự án.');
      throw err;
    }
  }

  /** `inProject` for the project of a node, with the node as it is under the lock. */
  private async inNodeProject<T>(
    nodeId: string,
    fn: (tx: Executor, project: OutfitProject, graph: Graph, node: OutfitNode) => Promise<T>,
  ): Promise<T> {
    const found = await repo.getNode(this.db, nodeId);
    if (!found) throw new NotFoundException(`outfit node ${nodeId} not found`);
    return this.inProject(found.projectId, async (tx, project, graph) => {
      const node = graph.node(nodeId);
      if (!node) throw new NotFoundException(`outfit node ${nodeId} not found`);
      return fn(tx, project, graph, node);
    });
  }

  private async loadGraph(tx: Executor, projectId: string): Promise<Graph> {
    const [nodes, edges] = await Promise.all([repo.listNodes(tx, projectId), repo.listEdges(tx, projectId)]);
    const chosen = nodes.map((n) => n.outputJobId).filter((id): id is string => id !== null);
    return new OutfitGraph(nodes, edges, await repo.getJobs(tx, chosen));
  }

  /** The one open job per node is a unique index; 409 on a second. */
  private async enqueue(exec: Executor, job: Parameters<typeof repo.insertJob>[1]): Promise<OutfitJob> {
    try {
      return await repo.insertJob(exec, job);
    } catch (err) {
      if (repo.isUniqueViolation(err)) throw new ConflictException(OPEN_JOB_MESSAGE);
      throw err;
    }
  }

  /**
   * Clears what the given nodes had chosen (a frame node's cut too) and cancels their open
   * jobs, upstream first. Job history stays. Answers what changed, node by node.
   */
  private async reset(tx: Executor, graph: Graph, ids: Iterable<string>): Promise<ResetEntry[]> {
    const entries: ResetEntry[] = [];
    for (const id of graph.ordered(new Set(ids))) {
      const node = graph.node(id)!;
      if (isInputType(node.type)) continue;
      const cleared: ResetEntry['cleared'] = [];
      if (node.outputJobId !== null) cleared.push('output');
      if (node.cutSeconds !== null) cleared.push('cut');
      if (cleared.length > 0) await repo.updateNode(tx, id, { outputJobId: null, cutSeconds: null });
      const cancelled = await repo.cancelOpenJobs(tx, id);
      if (cleared.length > 0 || cancelled.length > 0) entries.push({ node_id: id, cleared, cancelled_job_ids: cancelled });
    }
    return entries;
  }

  /** A node whose inputs changed: the node itself and everything downstream of it. */
  private resetFrom(tx: Executor, graph: Graph, targetIds: readonly string[]): Promise<ResetEntry[]> {
    return this.reset(tx, graph, [...targetIds, ...graph.descendants(targetIds)]);
  }

  /** JSON body: an `image`, `video`, `frame` or `concat` node. A prompted node without a prompt gets the default. */
  async createWorkNode(projectId: string, body: CreateWorkNodeBody) {
    const prompted = body.type === 'image' || body.type === 'video' ? body.type : null;
    if (prompted === null && body.prompt !== undefined) throw new BadRequestException([`prompt: a ${body.type} node has no prompt`]);
    return this.inProject(projectId, async (tx, _project, graph) => {
      const node = await repo.insertNode(tx, {
        id: randomUUID(),
        projectId,
        type: body.type,
        x: body.x,
        y: body.y,
        prompt: prompted ? (body.prompt ?? defaultPromptFor(prompted, null, false, false, graph.hasBackground)) : null,
      });
      return { node: nodeView(node), reset: [] as ResetEntry[] };
    });
  }

  /** Multipart: a `character`, `outfit` or `background` node with its image in `file`. */
  async createInputNode(projectId: string, body: CreateInputNodeBody, file: UploadedFile | undefined) {
    if (!file) throw new BadRequestException(['file: an image is required']);
    const ext = sniffImage(await readHead(file.path));
    if (ext === null) throw new BadRequestException(['file: must be a JPEG, PNG or WebP image']);
    if (!(await repo.getProject(this.db, projectId))) throw new NotFoundException(`outfit project ${projectId} not found`);
    const id = randomUUID();
    const key = uploadKey(projectId, id, ext);
    let inserted = false;
    try {
      await this.storage.put(key, createReadStream(file.path), file.size);
      const node = await this.inProject(projectId, (tx) =>
        repo.insertNode(tx, { id, projectId, type: body.type, x: body.x, y: body.y, uploadKey: key }),
      );
      inserted = true;
      return { node: nodeView(node), reset: [] as ResetEntry[] };
    } finally {
      if (!inserted) await this.removeKeys([key]);
    }
  }

  /** Position, prompt or transition. None of them resets anything; queued jobs keep their input. */
  async patchNode(nodeId: string, body: PatchNodeBody) {
    return this.inNodeProject(nodeId, async (tx, _project, _graph, node) => {
      if (body.prompt !== undefined && node.type !== 'image' && node.type !== 'video') {
        throw new BadRequestException([`prompt: a ${node.type} node has no prompt`]);
      }
      if (body.transition !== undefined && node.type !== 'concat') {
        throw new BadRequestException([`transition: a ${node.type} node has no transition`]);
      }
      const updated = await repo.updateNode(tx, nodeId, {
        x: body.x,
        y: body.y,
        prompt: body.prompt,
        transition: body.transition,
      });
      return { node: nodeView(updated), reset: [] as ResetEntry[] };
    });
  }

  /**
   * Refused while the node has an open job. Otherwise the nodes it fed lose that input, so
   * they and everything downstream are reset; then the node goes with its edges, its jobs and
   * their files, and the clips of a join it fed close ranks.
   */
  async deleteNode(nodeId: string) {
    const { keys, reset } = await this.inNodeProject(nodeId, async (tx, _project, graph) => {
      if (await repo.hasOpenJob(tx, nodeId)) {
        throw new ConflictException('Node này đang có job chờ hoặc đang chạy; hãy huỷ job trước khi xoá.');
      }
      const fed = [...new Set(graph.edges.filter((e) => e.sourceId === nodeId).map((e) => e.targetId))];
      const reset = await this.resetFrom(tx, graph, fed);
      const keys = await repo.deleteNode(tx, nodeId);
      for (const target of fed) {
        const clips = graph.inputs(target, 'clip').filter((e) => e.sourceId !== nodeId);
        if (clips.length > 0) await repo.setClipOrder(tx, clips.map((e) => e.id));
      }
      return { keys, reset };
    });
    await this.removeKeys(keys);
    return { deleted: true, files: keys.length, reset };
  }

  /**
   * Wires `source_id` into a slot of `target_id` (rules in `SLOT_RULES`: source type, one edge
   * per single slot, no cycle, same project). A clip goes last. The target's inputs changed,
   * so it and everything downstream are reset.
   */
  async createEdge(projectId: string, body: CreateEdgeBody) {
    return this.inProject(projectId, async (tx, _project, graph) => {
      const refusal = graph.edgeRefusal(body.source_id, body.target_id, body.slot);
      if (refusal) {
        throw refusal.status === 400 ? new BadRequestException([refusal.message]) : new ConflictException(refusal.message);
      }
      const edge = await repo.insertEdge(tx, {
        projectId,
        sourceId: body.source_id,
        targetId: body.target_id,
        slot: body.slot,
        position: body.slot === 'clip' ? graph.inputs(body.target_id, 'clip').length : 0,
      });
      const reset = await this.resetFrom(tx, graph, [body.target_id]);
      return { edge: edgeView(edge), reset };
    });
  }

  /** Resets the target and everything downstream; the remaining clips of a join close ranks. */
  async deleteEdge(edgeId: string) {
    const found = await repo.getEdge(this.db, edgeId);
    if (!found) throw new NotFoundException(`outfit edge ${edgeId} not found`);
    return this.inProject(found.projectId, async (tx, _project, graph) => {
      const edge = graph.edges.find((e) => e.id === edgeId);
      if (!edge) throw new NotFoundException(`outfit edge ${edgeId} not found`);
      const reset = await this.resetFrom(tx, graph, [edge.targetId]);
      await repo.deleteEdge(tx, edgeId);
      if (edge.slot === 'clip') {
        const rest = graph.inputs(edge.targetId, 'clip').filter((e) => e.id !== edgeId);
        await repo.setClipOrder(tx, rest.map((e) => e.id));
      }
      return { deleted: true, reset };
    });
  }

  /** The full new clip order of a `concat` node. A different order resets the node (and what follows). */
  async setClipOrder(nodeId: string, edgeIds: readonly string[]) {
    return this.inNodeProject(nodeId, async (tx, _project, graph, node) => {
      if (node.type !== 'concat') throw new BadRequestException([`node: a ${node.type} node has no clips`]);
      const currentEdges = graph.inputs(nodeId, 'clip');
      const current = currentEdges.map((e) => e.id);
      const sameSet =
        new Set(edgeIds).size === edgeIds.length &&
        edgeIds.length === current.length &&
        edgeIds.every((id) => current.includes(id));
      if (!sameSet) throw new BadRequestException(['edge_ids: must list every clip edge of this node exactly once']);
      if (sameJson(edgeIds, current)) return { edges: currentEdges.map(edgeView), reset: [] as ResetEntry[] };
      await repo.setClipOrder(tx, edgeIds);
      const reset = await this.resetFrom(tx, graph, [nodeId]);
      const edges = (await repo.listEdges(tx, node.projectId)).filter((e) => e.targetId === nodeId && e.slot === 'clip');
      return { edges: edges.sort((a, b) => a.position - b.position).map(edgeView), reset };
    });
  }

  /**
   * Queues the job of an `image`, `video` or `concat` node from its current inputs and prompt,
   * frozen into the job: image `{ prompt, inputs: [subject, outfit?, background?] }`, video
   * `{ prompt, inputs: [image], seconds, size }`, join `{ inputs, clips, transition }`. The only
   * route that queues paid work. 409 with the reason when an input or its output is missing,
   * the prompt is empty, the join has no transition, or the node already has an open job.
   */
  async run(nodeId: string) {
    return this.inNodeProject(nodeId, async (tx, project, graph, node) => {
      if (!isRunnableType(node.type)) {
        throw new BadRequestException([`node: a ${node.type} node does not run (a frame node runs by its cut)`]);
      }
      let job: OutfitJob;
      if (node.type === 'concat') {
        const clips = graph.clips(node);
        if (!clips.ok) throw new ConflictException(clips.reason);
        if (node.transition === null) throw new ConflictException('Node Ghép video chưa chọn kiểu chuyển cảnh.');
        job = await this.enqueue(tx, {
          projectId: project.id,
          nodeId,
          kind: 'concat',
          provider: null,
          input: { inputs: clips.value.map((c) => c.video_key), clips: clips.value, transition: node.transition },
        });
      } else {
        if (!node.prompt?.trim()) throw new ConflictException('Node này chưa có prompt.');
        const inputs = graph.fileInputs(node);
        if (!inputs.ok) throw new ConflictException(inputs.reason);
        job = await this.enqueue(tx, {
          projectId: project.id,
          nodeId,
          kind: node.type,
          provider: node.type === 'image' ? project.imageProvider : project.videoProvider,
          input:
            node.type === 'image'
              ? { prompt: node.prompt, inputs: inputs.value }
              : { prompt: node.prompt, inputs: inputs.value, seconds: project.videoSeconds, size: project.videoSize },
        });
      }
      return { job: jobView(job), reset: [] as ResetEntry[] };
    });
  }

  /**
   * Makes a done `image`, `video` or `concat` job the variant its node passes downstream. The
   * job must have been built from the node's current inputs (a join: its current clips); an
   * older variant is 409. A different choice resets everything downstream of the node.
   */
  async accept(jobId: string) {
    const found = await repo.getJob(this.db, jobId);
    if (!found) throw new NotFoundException(`outfit job ${jobId} not found`);
    return this.inProject(found.projectId, async (tx, _project, graph) => {
      const job = await repo.getJob(tx, jobId);
      if (!job) throw new NotFoundException(`outfit job ${jobId} not found`);
      if (job.kind === 'frame') throw new ConflictException('Job cắt frame không cần chọn: nó đi theo điểm cắt.');
      if (job.state !== 'done') throw new ConflictException(`Job đang ở trạng thái ${job.state}, chưa chọn được.`);
      const node = graph.node(job.nodeId)!;
      const current = job.kind === 'concat' ? graph.clips(node) : graph.fileInputs(node);
      const frozen = job.kind === 'concat' ? clipTuples((job.input as { clips?: unknown }).clips) : inputKeys(job);
      if (!current.ok || !sameJson(frozen, job.kind === 'concat' ? clipTuples(current.value) : current.value)) {
        throw new ConflictException('Job này được tạo từ đầu vào cũ, không còn khớp với các node phía trước.');
      }
      if (node.outputJobId === job.id) return { job: jobView(job), node: nodeView(node), reset: [] as ResetEntry[] };
      const reset = await this.reset(tx, graph, graph.descendants([node.id]));
      const updated = await repo.updateNode(tx, node.id, { outputJobId: job.id });
      return { job: jobView(job), node: nodeView(updated), reset };
    });
  }

  /**
   * Sets where a `frame` node cuts the video wired into it (`0 < seconds < duration`) and
   * queues the frame job (ffmpeg, free), which becomes the node's output. `null` removes the
   * cut and the frame. The same cut again only re-queues a frame that failed or was cancelled;
   * a changed cut resets everything downstream.
   */
  async setCut(nodeId: string, seconds: number | null) {
    return this.inNodeProject(nodeId, async (tx, project, graph, node) => {
      if (node.type !== 'frame') throw new BadRequestException([`node: a ${node.type} node has no cut`]);
      if (seconds === null) {
        if (node.cutSeconds === null && node.outputJobId === null) {
          return { node: nodeView(node), frame_job: null, reset: [] as ResetEntry[] };
        }
        const reset = await this.reset(tx, graph, graph.descendants([nodeId]));
        await repo.cancelOpenJobs(tx, nodeId);
        const updated = await repo.updateNode(tx, nodeId, { cutSeconds: null, outputJobId: null });
        return { node: nodeView(updated), frame_job: null, reset };
      }

      const video = graph.frameSource(node);
      if (!video.ok) throw new ConflictException(video.reason);
      const duration = durationOf(video.value);
      if (duration === null) throw new ConflictException('Video này không có thời lượng, không cắt được.');
      if (!(seconds < duration)) {
        throw new BadRequestException([`seconds: must be between 0 and ${duration} (the video's length)`]);
      }

      const currentFrame = node.outputJobId ? await repo.getJob(tx, node.outputJobId) : null;
      // `cut_seconds` is a double, so the player's time reads back bit-equal and plain
      // equality is exact.
      const unchanged = seconds === node.cutSeconds;
      if (unchanged && currentFrame && ['pending', 'running', 'done'].includes(currentFrame.state)) {
        return { node: nodeView(node), frame_job: jobView(currentFrame), reset: [] as ResetEntry[] };
      }
      const reset = unchanged ? [] : await this.reset(tx, graph, graph.descendants([nodeId]));
      // A frame still queued or running for the old cut is of no use any more.
      await repo.cancelOpenJobs(tx, nodeId);
      const frame = await this.enqueue(tx, {
        projectId: project.id,
        nodeId,
        kind: 'frame',
        provider: null,
        input: { inputs: [video.value.outputKey!], seconds },
      });
      const updated = await repo.updateNode(tx, nodeId, { cutSeconds: seconds, outputJobId: frame.id });
      return { node: nodeView(updated), frame_job: jobView(frame), reset };
    });
  }

  /** A pending job is cancelled; a running one too, and its worker's result is dropped. */
  async cancel(jobId: string) {
    const job = await repo.cancelJob(this.db, jobId);
    if (job) return jobView(job);
    const existing = await repo.getJob(this.db, jobId);
    if (!existing) throw new NotFoundException(`outfit job ${jobId} not found`);
    throw new ConflictException(`Job đã ở trạng thái ${existing.state}, không huỷ được.`);
  }

  // ---- worker ----

  async claim(body: ClaimBody) {
    const job = await repo.claimNextJob(this.db, {
      leaseSeconds: OUTFIT_LEASE_SECONDS,
      maxAttempts: OUTFIT_MAX_ATTEMPTS,
      kinds: body.kinds,
    });
    if (!job) return { job: null };
    return {
      job: {
        id: job.id,
        claim: job.claim,
        project_id: job.projectId,
        node_id: job.nodeId,
        kind: job.kind,
        provider: job.provider,
        input: job.input,
        input_count: inputKeys(job).length,
        attempts: job.attempts,
        // Set when an earlier attempt already submitted (and paid for) the provider task:
        // the worker resumes it instead of submitting again.
        provider_task_id: job.providerTaskId,
        lease_expires_at: job.leaseExpiresAt?.toISOString() ?? null,
      },
    };
  }

  private stale(): ConflictException {
    return new ConflictException('Claim không còn hiệu lực: job đã xong, đã huỷ hoặc đã giao cho worker khác.');
  }

  /** Input file `index` of a job, only under its current claim, and only a file of the job's own project. */
  async openInput(id: string, index: number, claim: string): Promise<{ object: MediaObject; contentType: string }> {
    const job = await repo.heldJob(this.db, id, claim);
    if (!job) {
      if (!(await repo.getJob(this.db, id))) throw new NotFoundException(`outfit job ${id} not found`);
      throw this.stale();
    }
    const key = inputKeys(job)[index];
    const ext = key === undefined ? null : outfitKeyExt(key);
    if (key === undefined || ext === null || keyProject(key) !== job.projectId) {
      throw new NotFoundException(`outfit job ${id} has no input ${index}`);
    }
    const object = await this.reader.open(key);
    if (!object) throw new NotFoundException(`input ${index} of outfit job ${id} is missing from storage`);
    return { object, contentType: OUTFIT_CONTENT_TYPES[ext] };
  }

  async heartbeat(id: string, claim: string) {
    const lease = await repo.extendLease(this.db, id, claim, OUTFIT_LEASE_SECONDS);
    if (lease) return { lease_expires_at: lease.toISOString() };
    if (!(await repo.getJob(this.db, id))) throw new NotFoundException(`outfit job ${id} not found`);
    throw this.stale();
  }

  /**
   * The provider task a video job's worker just submitted, stored under the current claim
   * only, so the job claimed again after that worker died resumes the paid task. 409 for a
   * stale claim, a job that is not a video, or a job that already holds another task id.
   */
  async recordProviderTask(id: string, body: ProviderTaskBody) {
    if (await repo.recordProviderTask(this.db, id, body.claim, body.task_id)) return { provider_task_id: body.task_id };
    const job = await repo.getJob(this.db, id);
    if (!job) throw new NotFoundException(`outfit job ${id} not found`);
    if (!(await repo.heldJob(this.db, id, body.claim))) throw this.stale();
    if (job.kind !== 'video') throw new ConflictException('Chỉ job video mới có mã task của provider.');
    throw new ConflictException(`Job này đã có mã task ${job.providerTaskId}; không thay bằng mã khác.`);
  }

  /** The worker's error: stored (cut to 2000 characters) under the current claim only. */
  async resultError(id: string, body: ResultErrorBody) {
    const job = await repo.getJob(this.db, id);
    if (!job) throw new NotFoundException(`outfit job ${id} not found`);
    if (job.state === 'cancelled') return { state: 'cancelled' as const };
    if (!(await repo.failJob(this.db, id, body.claim, body.error))) throw this.stale();
    return { state: 'failed' as const };
  }

  /**
   * The worker's output file. Checked against the job's kind (an image for image and frame
   * jobs, an mp4 for video and join jobs), streamed to storage under a fresh name, then
   * accepted in one statement that re-checks the claim; a refused file is removed again. A job
   * cancelled while it ran answers `cancelled` and keeps nothing.
   */
  async resultFile(id: string, body: ResultFileBody, file: UploadedFile) {
    const job = await repo.getJob(this.db, id);
    if (!job) throw new NotFoundException(`outfit job ${id} not found`);
    if (job.state === 'cancelled') return { state: 'cancelled' as const };
    if (!(await repo.heldJob(this.db, id, body.claim))) throw this.stale();

    const head = await readHead(file.path);
    const isVideo = job.kind === 'video' || job.kind === 'concat';
    const ext: OutfitFileExt | null = isVideo ? (sniffMp4(head) ? 'mp4' : null) : sniffImage(head);
    if (ext === null) {
      throw new BadRequestException([`file: a ${job.kind} job's output must be ${isVideo ? 'an mp4 video' : 'a JPEG, PNG or WebP image'}`]);
    }
    const meta: OutputMeta & { mime: string } = { ...body.meta, mime: OUTFIT_CONTENT_TYPES[ext] };
    if (isVideo && meta.duration === undefined) throw new BadRequestException(['meta.duration: required for a video']);

    const key = outputKey(job.projectId, id, randomUUID(), ext);
    let stored = false;
    try {
      await this.storage.put(key, createReadStream(file.path), file.size);
      stored = await repo.finishJob(this.db, id, body.claim, key, meta);
    } finally {
      if (!stored) await this.removeKeys([key]);
    }
    if (!stored) {
      // Cancelled while the file was uploading: dropped, as the worker was told on any other path.
      if ((await repo.getJob(this.db, id))?.state === 'cancelled') return { state: 'cancelled' as const };
      throw this.stale();
    }
    return { state: 'done' as const, output_key: key, output_meta: meta };
  }
}

/** Removes multer's temporary files once a request is over, whatever happened. */
export async function removeTempFiles(files: ReadonlyArray<UploadedFile | undefined>): Promise<void> {
  await Promise.all(
    files.map(async (f) => {
      if (!f) return;
      try {
        await unlink(f.path);
      } catch {
        // Already gone.
      }
    }),
  );
}
