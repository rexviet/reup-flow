import { and, asc, count, desc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { Executor } from '../db/executor';
import { outfitEdges, outfitJobs, outfitNodes, outfitProjects } from '../db/schema';
import type { OutfitJobKind } from './outfit.schemas';

export type OutfitProject = typeof outfitProjects.$inferSelect;
export type OutfitNode = typeof outfitNodes.$inferSelect;
export type OutfitEdge = typeof outfitEdges.$inferSelect;
export type OutfitJob = typeof outfitJobs.$inferSelect;
export type NewOutfitProject = typeof outfitProjects.$inferInsert;
export type NewOutfitNode = typeof outfitNodes.$inferInsert & { id: string; projectId: string };
export type NewOutfitEdge = Omit<typeof outfitEdges.$inferInsert, 'id'>;
export type NodePatch = Partial<Pick<OutfitNode, 'x' | 'y' | 'prompt' | 'transition' | 'cutSeconds' | 'outputJobId'>>;
export type ProjectPatch = Partial<Pick<OutfitProject, 'name' | 'imageProvider' | 'videoProvider'>>;

export interface ClaimOptions {
  leaseSeconds: number;
  maxAttempts: number;
  kinds?: readonly OutfitJobKind[];
}

/** Whether `err` (or the driver error drizzle wrapped in it) is a unique-index violation. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

// ---- projects ----

/** The project with its first graph, in one transaction. */
export async function insertProjectGraph(
  exec: Executor,
  project: NewOutfitProject & { id: string },
  nodes: readonly NewOutfitNode[],
  edges: readonly Omit<NewOutfitEdge, 'projectId'>[],
): Promise<void> {
  await exec.transaction(async (tx) => {
    await tx.insert(outfitProjects).values(project);
    await tx.insert(outfitNodes).values([...nodes]);
    if (edges.length > 0) await tx.insert(outfitEdges).values(edges.map((e) => ({ ...e, projectId: project.id })));
  });
}

export async function getProject(exec: Executor, id: string): Promise<OutfitProject | null> {
  const [row] = await exec.select().from(outfitProjects).where(eq(outfitProjects.id, id)).limit(1);
  return row ?? null;
}

/**
 * Locks the project's row for the rest of the transaction, so two graph actions on one
 * project (an accept and a cut, an edge and a run) see each other's effects instead of racing.
 */
export async function lockProject(exec: Executor, id: string): Promise<OutfitProject | null> {
  const [row] = await exec.select().from(outfitProjects).where(eq(outfitProjects.id, id)).for('update');
  return row ?? null;
}

/** Newest first, with the number of nodes. */
export async function listProjects(exec: Executor, limit: number) {
  return exec
    .select({ project: outfitProjects, nodes: count(outfitNodes.id) })
    .from(outfitProjects)
    .leftJoin(outfitNodes, eq(outfitNodes.projectId, outfitProjects.id))
    .groupBy(outfitProjects.id)
    .orderBy(desc(outfitProjects.createdAt), desc(outfitProjects.id))
    .limit(limit);
}

export async function updateProject(exec: Executor, id: string, patch: ProjectPatch): Promise<OutfitProject | null> {
  const [row] = await exec
    .update(outfitProjects)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(eq(outfitProjects.id, id))
    .returning();
  return row ?? null;
}

/** Every upload and output key of the nodes matched by `nodeWhere`. */
async function nodeKeys(exec: Executor, nodeWhere: ReturnType<typeof eq>): Promise<string[]> {
  const uploads = await exec.select({ key: outfitNodes.uploadKey }).from(outfitNodes).where(nodeWhere);
  const outputs = await exec
    .select({ key: outfitJobs.outputKey })
    .from(outfitJobs)
    .innerJoin(outfitNodes, eq(outfitNodes.id, outfitJobs.nodeId))
    .where(and(nodeWhere, sql`${outfitJobs.outputKey} IS NOT NULL`));
  return [...uploads, ...outputs].map((r) => r.key).filter((k): k is string => typeof k === 'string');
}

/** Deletes the project with its nodes, edges and jobs; answers every storage key it held. */
export async function deleteProject(exec: Executor, id: string): Promise<string[] | null> {
  return exec.transaction(async (tx) => {
    const project = await lockProject(tx, id);
    if (!project) return null;
    const keys = await nodeKeys(tx, eq(outfitNodes.projectId, id));
    await tx.delete(outfitProjects).where(eq(outfitProjects.id, id));
    return keys;
  });
}

// ---- nodes and edges ----

export async function getNode(exec: Executor, id: string): Promise<OutfitNode | null> {
  const [row] = await exec.select().from(outfitNodes).where(eq(outfitNodes.id, id)).limit(1);
  return row ?? null;
}

/** In creation order. */
export async function listNodes(exec: Executor, projectId: string): Promise<OutfitNode[]> {
  return exec
    .select()
    .from(outfitNodes)
    .where(eq(outfitNodes.projectId, projectId))
    .orderBy(asc(outfitNodes.createdAt), asc(outfitNodes.x), asc(outfitNodes.y), asc(outfitNodes.id));
}

export async function insertNode(exec: Executor, node: NewOutfitNode): Promise<OutfitNode> {
  const [row] = await exec.insert(outfitNodes).values(node).returning();
  return row!;
}

export async function updateNode(exec: Executor, id: string, patch: NodePatch): Promise<OutfitNode> {
  const [row] = await exec
    .update(outfitNodes)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(eq(outfitNodes.id, id))
    .returning();
  if (!row) throw new Error(`outfit node ${id} vanished`);
  return row;
}

/** Deletes the node with its edges and jobs (foreign keys cascade); answers its storage keys. */
export async function deleteNode(exec: Executor, id: string): Promise<string[]> {
  const keys = await nodeKeys(exec, eq(outfitNodes.id, id));
  await exec.delete(outfitNodes).where(eq(outfitNodes.id, id));
  return keys;
}

export async function listEdges(exec: Executor, projectId: string): Promise<OutfitEdge[]> {
  return exec
    .select()
    .from(outfitEdges)
    .where(eq(outfitEdges.projectId, projectId))
    .orderBy(asc(outfitEdges.targetId), asc(outfitEdges.slot), asc(outfitEdges.position), asc(outfitEdges.id));
}

export async function getEdge(exec: Executor, id: string): Promise<OutfitEdge | null> {
  const [row] = await exec.select().from(outfitEdges).where(eq(outfitEdges.id, id)).limit(1);
  return row ?? null;
}

export async function insertEdge(exec: Executor, edge: NewOutfitEdge): Promise<OutfitEdge> {
  const [row] = await exec.insert(outfitEdges).values(edge).returning();
  return row!;
}

export async function deleteEdge(exec: Executor, id: string): Promise<void> {
  await exec.delete(outfitEdges).where(eq(outfitEdges.id, id));
}

/**
 * Sets clip positions in the given order. The slot key is deferred, so two clips may hold
 * the same position in between; it is checked at COMMIT.
 */
export async function setClipOrder(exec: Executor, edgeIds: readonly string[]): Promise<void> {
  for (const [position, id] of edgeIds.entries()) {
    await exec.update(outfitEdges).set({ position }).where(eq(outfitEdges.id, id));
  }
}

// ---- jobs ----

export async function insertJob(
  exec: Executor,
  job: { projectId: string; nodeId: string; kind: OutfitJobKind; provider: string | null; input: Record<string, unknown> },
): Promise<OutfitJob> {
  const [row] = await exec.insert(outfitJobs).values(job).returning();
  return row!;
}

export async function getJob(exec: Executor, id: string): Promise<OutfitJob | null> {
  const [row] = await exec.select().from(outfitJobs).where(eq(outfitJobs.id, id)).limit(1);
  return row ?? null;
}

/** Jobs by id, in no particular order; unknown ids are skipped. */
export async function getJobs(exec: Executor, ids: readonly string[]): Promise<OutfitJob[]> {
  if (ids.length === 0) return [];
  return exec.select().from(outfitJobs).where(inArray(outfitJobs.id, [...ids]));
}

/** Every job of a project, newest first: the variants of each node. */
export async function listJobs(exec: Executor, projectId: string): Promise<OutfitJob[]> {
  return exec
    .select()
    .from(outfitJobs)
    .where(eq(outfitJobs.projectId, projectId))
    .orderBy(desc(outfitJobs.createdAt), desc(outfitJobs.id));
}

/**
 * Claims the oldest job that is pending or whose worker's lease ran out, under a fresh claim
 * and a lease on the database clock; the same SQL as `claimNextMatch`. `FOR UPDATE SKIP
 * LOCKED` lets two workers ask at once. `attempts` counts claims: a job claimed `maxAttempts`
 * times whose lease ran out again is failed here instead of claimed.
 */
export async function claimNextJob(exec: Executor, opts: ClaimOptions): Promise<OutfitJob | null> {
  const expired = and(eq(outfitJobs.state, 'running'), lt(outfitJobs.leaseExpiresAt, sql`now()`));
  const exhausted = exec
    .select({ id: outfitJobs.id })
    .from(outfitJobs)
    .where(and(expired, gte(outfitJobs.attempts, opts.maxAttempts)))
    .for('update', { skipLocked: true });
  await exec
    .update(outfitJobs)
    .set({
      state: 'failed',
      claim: null,
      leaseExpiresAt: null,
      error: `the outfit worker did not finish after ${opts.maxAttempts} attempts`,
      updatedAt: sql`now()`,
    })
    .where(inArray(outfitJobs.id, exhausted));

  const claimable = exec
    .select({ id: outfitJobs.id })
    .from(outfitJobs)
    .where(
      and(
        lt(outfitJobs.attempts, opts.maxAttempts),
        or(eq(outfitJobs.state, 'pending'), expired),
        opts.kinds ? inArray(outfitJobs.kind, [...opts.kinds]) : undefined,
      ),
    )
    .orderBy(asc(outfitJobs.createdAt))
    .limit(1)
    .for('update', { skipLocked: true });
  const [claimed] = await exec
    .update(outfitJobs)
    .set({
      state: 'running',
      claim: sql`gen_random_uuid()`,
      leaseExpiresAt: sql`now() + make_interval(secs => ${opts.leaseSeconds})`,
      attempts: sql`${outfitJobs.attempts} + 1`,
      error: null,
      updatedAt: sql`now()`,
    })
    .where(inArray(outfitJobs.id, claimable))
    .returning();
  return claimed ?? null;
}

const holds = (id: string, claim: string) =>
  and(eq(outfitJobs.id, id), eq(outfitJobs.claim, claim), eq(outfitJobs.state, 'running'));

/** The job, only while `claim` is its current claim. */
export async function heldJob(exec: Executor, id: string, claim: string): Promise<OutfitJob | null> {
  const [row] = await exec.select().from(outfitJobs).where(holds(id, claim)).limit(1);
  return row ?? null;
}

/**
 * Stores the output, only while `claim` is still current; false (nothing stored) when the
 * lease ran out and the job went to another worker, it was cancelled, or this result was
 * already accepted. One statement, so the claim check and the write cannot be split.
 */
export async function finishJob(
  exec: Executor,
  id: string,
  claim: string,
  outputKey: string,
  meta: Record<string, unknown>,
): Promise<boolean> {
  const rows = await exec
    .update(outfitJobs)
    .set({ state: 'done', claim: null, leaseExpiresAt: null, outputKey, outputMeta: meta, error: null, updatedAt: sql`now()` })
    .where(holds(id, claim))
    .returning({ id: outfitJobs.id });
  return rows.length > 0;
}

/**
 * Stores a video job's provider task id, only while `claim` is current, and never over a
 * different id the job already holds (the same id again is a no-op); false otherwise.
 */
export async function recordProviderTask(exec: Executor, id: string, claim: string, taskId: string): Promise<boolean> {
  const rows = await exec
    .update(outfitJobs)
    .set({ providerTaskId: taskId, updatedAt: sql`now()` })
    .where(
      and(
        holds(id, claim),
        eq(outfitJobs.kind, 'video'),
        or(isNull(outfitJobs.providerTaskId), eq(outfitJobs.providerTaskId, taskId)),
      ),
    )
    .returning({ id: outfitJobs.id });
  return rows.length > 0;
}

/** Records the worker's error, only while `claim` is current (see `finishJob`). */
export async function failJob(exec: Executor, id: string, claim: string, error: string): Promise<boolean> {
  const rows = await exec
    .update(outfitJobs)
    .set({ state: 'failed', claim: null, leaseExpiresAt: null, error, updatedAt: sql`now()` })
    .where(holds(id, claim))
    .returning({ id: outfitJobs.id });
  return rows.length > 0;
}

/** Extends the lease under the current claim; null once the claim is gone (cancelled, re-claimed, done). */
export async function extendLease(exec: Executor, id: string, claim: string, leaseSeconds: number): Promise<Date | null> {
  const [row] = await exec
    .update(outfitJobs)
    .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`, updatedAt: sql`now()` })
    .where(holds(id, claim))
    .returning({ lease: outfitJobs.leaseExpiresAt });
  return row?.lease ?? null;
}

const isOpen = () => inArray(outfitJobs.state, ['pending', 'running']);

/**
 * Cancels a pending or running job. A running one loses its claim (the claim CHECK), so its
 * worker's heartbeat answers 409 and its result is dropped.
 */
export async function cancelJob(exec: Executor, id: string): Promise<OutfitJob | null> {
  const [row] = await exec
    .update(outfitJobs)
    .set({ state: 'cancelled', claim: null, leaseExpiresAt: null, updatedAt: sql`now()` })
    .where(and(eq(outfitJobs.id, id), isOpen()))
    .returning();
  return row ?? null;
}

/** Cancels the open job of a node (built from inputs a reset cleared); answers the ids cancelled. */
export async function cancelOpenJobs(exec: Executor, nodeId: string): Promise<string[]> {
  const rows = await exec
    .update(outfitJobs)
    .set({ state: 'cancelled', claim: null, leaseExpiresAt: null, updatedAt: sql`now()` })
    .where(and(eq(outfitJobs.nodeId, nodeId), isOpen()))
    .returning({ id: outfitJobs.id });
  return rows.map((r) => r.id);
}

/** Whether the node has a pending or running job. */
export async function hasOpenJob(exec: Executor, nodeId: string): Promise<boolean> {
  const [row] = await exec
    .select({ id: outfitJobs.id })
    .from(outfitJobs)
    .where(and(eq(outfitJobs.nodeId, nodeId), isOpen()))
    .limit(1);
  return row !== undefined;
}
