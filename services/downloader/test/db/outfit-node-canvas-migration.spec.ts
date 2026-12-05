/**
 * The node-canvas migration: on a database holding list-shaped outfit projects it deletes
 * them and turns the tables into nodes, edges and node-keyed jobs. Its constraints refuse
 * the rows the graph code must never store, deleting a node takes its edges and jobs with
 * it, and the rollback restores the list-shaped tables exactly.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { FORWARD_MIGRATIONS, createEmptySchema, createTestPool, dropSchema, testSchemaName } from '../support/db';

jest.setTimeout(60_000);

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const UP = readFileSync(resolve(MIGRATIONS_DIR, '261203-outfit-node-canvas.sql'), 'utf8');
const DOWN = readFileSync(resolve(MIGRATIONS_DIR, '261203-outfit-node-canvas.down.sql'), 'utf8');
const BEFORE = FORWARD_MIGRATIONS.slice(
  0,
  FORWARD_MIGRATIONS.findIndex((f) => f.endsWith('261203-outfit-node-canvas.sql')),
);
const OUTFIT_TABLES = ['outfit_projects', 'outfit_items', 'outfit_nodes', 'outfit_edges', 'outfit_jobs'];
const INPUT = JSON.stringify({ prompt: 'p', inputs: ['outfit/c.png'] });

const SCHEMA = testSchemaName('outfit_node_canvas_mig');
let pool: Pool;

/** A schema with every migration before this one applied. */
async function fresh(): Promise<void> {
  await pool.end().catch(() => undefined);
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
  for (const file of BEFORE) await pool.query(readFileSync(file, 'utf8'));
}

/** Runs a statement that must fail and returns its error message. */
async function rejects(statement: string, params: unknown[] = []): Promise<string> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query(statement, params);
  } catch (err) {
    return (err as Error).message;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  throw new Error(`statement unexpectedly succeeded: ${statement}`);
}

async function presentTables(): Promise<string[]> {
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = ANY($2) ORDER BY table_name`,
    [SCHEMA, OUTFIT_TABLES],
  );
  return rows.map((r) => r.table_name);
}

/**
 * Columns, constraints and indexes of the given tables, sorted, with the schema name
 * removed: two snapshots are equal exactly when the tables have the same shape.
 */
async function catalog(tables: string[]): Promise<string[]> {
  const { rows } = await pool.query<{ line: string }>(
    `SELECT format('col %s.%s %s null=%s default=%s', table_name, column_name, data_type, is_nullable,
                   column_default) AS line
       FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2)
     UNION ALL
     SELECT format('con %s.%s %s deferrable=%s', t.relname, c.conname, pg_get_constraintdef(c.oid),
                   c.condeferrable)
       FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relname = ANY($2)
     UNION ALL
     SELECT format('idx %s', indexdef) FROM pg_indexes WHERE schemaname = $1 AND tablename = ANY($2)`,
    [SCHEMA, tables],
  );
  return rows.map((r) => r.line.split(`${SCHEMA}.`).join('')).sort();
}

/** Tables outside the outfit tool, which this migration must not touch. */
async function otherTables(): Promise<string[]> {
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND NOT (table_name = ANY($2)) ORDER BY table_name`,
    [SCHEMA, OUTFIT_TABLES],
  );
  return rows.map((r) => r.table_name);
}

async function project(): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO outfit_projects (name, image_provider, video_provider)
     VALUES ('p', 'muse2api', 'muse2api') RETURNING id`,
  );
  return rows[0].id;
}

async function node(projectId: string, type: string, extra: Record<string, unknown> = {}): Promise<string> {
  const upload = ['character', 'outfit', 'background'].includes(type) ? `outfit/${type}.png` : null;
  const columns = { upload_key: upload, ...extra };
  const names = Object.keys(columns);
  const { rows } = await pool.query(
    `INSERT INTO outfit_nodes (project_id, type, x, y, ${names.join(', ')})
     VALUES ($1, $2, 0, 0, ${names.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
    [projectId, type, ...Object.values(columns)],
  );
  return rows[0].id;
}

async function edge(projectId: string, source: string, target: string, slot: string, position = 0): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO outfit_edges (project_id, source_id, target_id, slot, position)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [projectId, source, target, slot, position],
  );
  return rows[0].id;
}

async function job(projectId: string, nodeId: string, kind = 'frame', state = 'pending'): Promise<string> {
  const provider = kind === 'image' || kind === 'video' ? 'muse2api' : null;
  const claim = state === 'running' ? `gen_random_uuid(), now() + interval '10 min'` : 'NULL, NULL';
  const { rows } = await pool.query(
    `INSERT INTO outfit_jobs (project_id, node_id, kind, provider, input, state, claim, lease_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${claim}) RETURNING id`,
    [projectId, nodeId, kind, provider, INPUT, state],
  );
  return rows[0].id;
}

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
});
afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

describe('upgrade from list-shaped projects', () => {
  it('deletes the old projects, their outfits and jobs, and changes only the outfit tables', async () => {
    await fresh();
    const { rows } = await pool.query(
      `INSERT INTO outfit_projects (name, character_key, prompt_start, prompt_swap, prompt_dance,
                                    image_provider, video_provider)
       VALUES ('old', 'outfit/c.png', 's', 'w', 'd', 'm', 'm') RETURNING id`,
    );
    const p = rows[0].id;
    const { rows: items } = await pool.query(
      `INSERT INTO outfit_items (project_id, position, outfit_key) VALUES ($1, 0, 'outfit/o.png') RETURNING id`,
      [p],
    );
    await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'image', 'm', $3)`,
      [p, items[0].id, INPUT],
    );
    await pool.query(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'concat', $2)`, [p, INPUT]);
    const othersBefore = await otherTables();
    const otherCatalogBefore = await catalog(othersBefore);

    await pool.query(UP);

    expect(await presentTables()).toEqual(['outfit_edges', 'outfit_jobs', 'outfit_nodes', 'outfit_projects']);
    const { rows: left } = await pool.query(
      `SELECT (SELECT count(*) FROM outfit_projects)::int AS projects,
              (SELECT count(*) FROM outfit_jobs)::int AS jobs`,
    );
    expect(left).toEqual([{ projects: 0, jobs: 0 }]);
    expect(await otherTables()).toEqual(othersBefore);
    expect(await catalog(othersBefore)).toEqual(otherCatalogBefore);
  });
});

describe('forward', () => {
  let p: string;
  let character: string;
  let image: string;
  let video: string;

  beforeAll(async () => {
    await fresh();
    await pool.query(UP);
    p = await project();
    character = await node(p, 'character');
    image = await node(p, 'image', { prompt: 'start' });
    video = await node(p, 'video', { prompt: 'dance' });
    await edge(p, character, image, 'subject');
    await edge(p, image, video, 'image');
  });

  it('keeps the project defaults and accepts a wired graph with jobs per node', async () => {
    const { rows } = await pool.query(`SELECT video_seconds, video_size FROM outfit_projects WHERE id = $1`, [p]);
    expect(rows).toEqual([{ video_seconds: 8, video_size: '720x1280' }]);
    const done = await job(p, image, 'image');
    await pool.query(
      `UPDATE outfit_jobs SET state = 'done', output_key = 'outfit/i.png' WHERE id = $1`,
      [done],
    );
    await pool.query(`UPDATE outfit_nodes SET output_job_id = $2 WHERE id = $1`, [image, done]);
    const frame = await node(p, 'frame', { cut_seconds: 5.5 });
    const concat = await node(p, 'concat', { transition: 'flash' });
    await edge(p, video, frame, 'video');
    await edge(p, frame, concat, 'clip', 0);
    await edge(p, video, concat, 'clip', 1);
    const { rows: edges } = await pool.query(`SELECT position FROM outfit_edges WHERE target_id = $1 ORDER BY 1`, [
      concat,
    ]);
    expect(edges).toEqual([{ position: 0 }, { position: 1 }]);
  });

  it.each([
    ['an input node without an upload', `INSERT INTO outfit_nodes (project_id, type, x, y) VALUES ($1, 'character', 0, 0)`, /outfit_nodes_upload_check/],
    ['an upload on a generating node', `INSERT INTO outfit_nodes (project_id, type, x, y, upload_key) VALUES ($1, 'image', 0, 0, 'k')`, /outfit_nodes_upload_check/],
    ['a prompt on a frame node', `INSERT INTO outfit_nodes (project_id, type, x, y, prompt) VALUES ($1, 'frame', 0, 0, 'p')`, /outfit_nodes_prompt_check/],
    ['a prompt over 20000 characters', `INSERT INTO outfit_nodes (project_id, type, x, y, prompt) VALUES ($1, 'video', 0, 0, repeat('a', 20001))`, /outfit_nodes_prompt_check/],
    ['a cut on a video node', `INSERT INTO outfit_nodes (project_id, type, x, y, cut_seconds) VALUES ($1, 'video', 0, 0, 3)`, /outfit_nodes_cut_check/],
    ['a cut at zero seconds', `INSERT INTO outfit_nodes (project_id, type, x, y, cut_seconds) VALUES ($1, 'frame', 0, 0, 0)`, /outfit_nodes_cut_check/],
    ['a transition on an image node', `INSERT INTO outfit_nodes (project_id, type, x, y, transition) VALUES ($1, 'image', 0, 0, 'cut')`, /outfit_nodes_transition_check/],
    ['an unknown transition', `INSERT INTO outfit_nodes (project_id, type, x, y, transition) VALUES ($1, 'concat', 0, 0, 'wipe')`, /outfit_nodes_transition_check/],
    ['a chosen output on an input node', `INSERT INTO outfit_nodes (project_id, type, x, y, upload_key, output_job_id) VALUES ($1, 'outfit', 0, 0, 'k', gen_random_uuid())`, /outfit_nodes_output_check/],
    ['an unknown node type', `INSERT INTO outfit_nodes (project_id, type, x, y) VALUES ($1, 'audio', 0, 0)`, /outfit_nodes_type_check/],
    ['a node without a position', `INSERT INTO outfit_nodes (project_id, type, y) VALUES ($1, 'image', 0)`, /null value in column "x"/],
  ])('refuses %s', async (_label, statement, error) => {
    expect(await rejects(statement, [p])).toMatch(error);
  });

  it('refuses a self edge', async () => {
    expect(
      await rejects(`INSERT INTO outfit_edges (project_id, source_id, target_id, slot) VALUES ($1, $2, $2, 'image')`, [
        p,
        image,
      ]),
    ).toMatch(/outfit_edges_self_check/);
  });

  it('refuses an unknown slot and a negative clip position', async () => {
    const sql = `INSERT INTO outfit_edges (project_id, source_id, target_id, slot, position) VALUES ($1, $2, $3, $4, $5)`;
    expect(await rejects(sql, [p, character, video, 'mask', 0])).toMatch(/outfit_edges_slot_check/);
    expect(await rejects(sql, [p, character, video, 'clip', -1])).toMatch(/outfit_edges_position_check/);
  });

  it('refuses an order on any slot but a clip, so a single slot cannot take a second edge', async () => {
    const other = await node(p, 'character');
    expect(
      await rejects(
        `INSERT INTO outfit_edges (project_id, source_id, target_id, slot, position) VALUES ($1, $2, $3, 'subject', 1)`,
        [p, other, image],
      ),
    ).toMatch(/outfit_edges_position_check/);
  });

  it('refuses a second edge into a single slot', async () => {
    const other = await node(p, 'character');
    // The slot key is deferred, so the violation is reported when the transaction commits.
    expect(
      await rejects(
        `INSERT INTO outfit_edges (project_id, source_id, target_id, slot) VALUES ($1, $2, $3, 'subject')`,
        [p, other, image],
      ),
    ).toMatch(/outfit_edges_slot_key/);
  });

  it('refuses the same wire twice into one slot', async () => {
    const concat = await node(p, 'concat');
    await edge(p, video, concat, 'clip', 0);
    expect(
      await rejects(
        `INSERT INTO outfit_edges (project_id, source_id, target_id, slot, position) VALUES ($1, $2, $3, 'clip', 1)`,
        [p, video, concat],
      ),
    ).toMatch(/outfit_edges_source_target_slot_key/);
  });

  it('lets two clips swap positions inside one transaction', async () => {
    const concat = await node(p, 'concat');
    const frame = await node(p, 'frame');
    const a = await edge(p, frame, concat, 'clip', 0);
    const b = await edge(p, video, concat, 'clip', 1);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE outfit_edges SET position = 1 WHERE id = $1`, [a]);
      await client.query(`UPDATE outfit_edges SET position = 0 WHERE id = $1`, [b]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const { rows } = await pool.query(`SELECT id FROM outfit_edges WHERE target_id = $1 ORDER BY position`, [concat]);
    expect(rows.map((r) => r.id)).toEqual([b, a]);
  });

  it('refuses an edge whose ends are in another project', async () => {
    const q = await project();
    const foreign = await node(q, 'character');
    const sql = `INSERT INTO outfit_edges (project_id, source_id, target_id, slot) VALUES ($1, $2, $3, 'subject')`;
    expect(await rejects(sql, [p, foreign, await node(p, 'image')])).toMatch(/outfit_edges_source_fkey/);
    expect(await rejects(sql, [p, character, await node(q, 'image')])).toMatch(/outfit_edges_target_fkey/);
  });

  it('refuses a job whose node is in another project, and a job without a node', async () => {
    const q = await project();
    const sql = `INSERT INTO outfit_jobs (project_id, node_id, kind, input) VALUES ($1, $2, 'frame', $3)`;
    expect(await rejects(sql, [q, image, INPUT])).toMatch(/outfit_jobs_node_fkey/);
    expect(await rejects(sql, [p, null, INPUT])).toMatch(/null value in column "node_id"/);
  });

  it('refuses a second open job on one node, and allows one again once it ends', async () => {
    const n = await node(p, 'video', { prompt: 'dance' });
    const first = await job(p, n, 'video', 'running');
    const sql = `INSERT INTO outfit_jobs (project_id, node_id, kind, provider, input) VALUES ($1, $2, 'video', 'm', $3)`;
    expect(await rejects(sql, [p, n, INPUT])).toMatch(/outfit_jobs_one_open_idx/);
    await pool.query(
      `UPDATE outfit_jobs SET state = 'cancelled', claim = NULL, lease_expires_at = NULL WHERE id = $1`,
      [first],
    );
    await job(p, n, 'video');
    // Another node of the same project is not blocked by it.
    await job(p, await node(p, 'video', { prompt: 'dance' }), 'video');
  });

  it('deletes a node with its edges and jobs, and leaves the rest of the graph alone', async () => {
    const q = await project();
    const c = await node(q, 'character');
    const i = await node(q, 'image', { prompt: 'p' });
    const v = await node(q, 'video', { prompt: 'd' });
    await edge(q, c, i, 'subject');
    await edge(q, i, v, 'image');
    await job(q, i, 'image');
    const kept = await job(q, v, 'video');
    await pool.query(`DELETE FROM outfit_nodes WHERE id = $1`, [i]);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM outfit_nodes WHERE project_id = $1)::int AS nodes,
              (SELECT count(*) FROM outfit_edges WHERE project_id = $1)::int AS edges,
              (SELECT array_agg(id) FROM outfit_jobs WHERE project_id = $1) AS jobs`,
      [q],
    );
    expect(rows).toEqual([{ nodes: 2, edges: 0, jobs: [kept] }]);
  });

  it('deletes the nodes, edges and jobs with their project', async () => {
    const q = await project();
    const c = await node(q, 'character');
    const i = await node(q, 'image');
    await edge(q, c, i, 'subject');
    await job(q, i, 'image');
    await pool.query(`DELETE FROM outfit_projects WHERE id = $1`, [q]);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM outfit_nodes WHERE project_id = $1)::int AS nodes,
              (SELECT count(*) FROM outfit_edges WHERE project_id = $1)::int AS edges,
              (SELECT count(*) FROM outfit_jobs WHERE project_id = $1)::int AS jobs`,
      [q],
    );
    expect(rows).toEqual([{ nodes: 0, edges: 0, jobs: 0 }]);
  });
});

describe('rollback', () => {
  const LIST_TABLES = ['outfit_projects', 'outfit_items', 'outfit_jobs'];

  it('restores the list-shaped tables (names, types, constraints, indexes), with graph rows in them, and applies forward again', async () => {
    await fresh();
    const listShape = await catalog(LIST_TABLES);
    await pool.query(UP);
    const graphShape = await catalog(OUTFIT_TABLES);
    // Two empty snapshots would compare equal and prove nothing.
    expect(listShape.filter((l) => l.includes('INDEX outfit_jobs_item_idx ON') || l.includes('outfit_jobs_item_fkey')))
      .toHaveLength(2);
    expect(graphShape.filter((l) => l.startsWith('con outfit_edges.outfit_edges_slot_key') && l.endsWith('deferrable=t')))
      .toHaveLength(1);
    const p = await project();
    const c = await node(p, 'character');
    const i = await node(p, 'image');
    await edge(p, c, i, 'subject');
    await job(p, i, 'image');

    await pool.query(DOWN);
    expect(await presentTables()).toEqual(['outfit_items', 'outfit_jobs', 'outfit_projects']);
    expect(await catalog(LIST_TABLES)).toEqual(listShape);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM outfit_projects`);
    expect(rows).toEqual([{ n: 0 }]);

    await pool.query(UP);
    expect(await catalog(OUTFIT_TABLES)).toEqual(graphShape);
  });
});
