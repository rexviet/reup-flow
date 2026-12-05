/**
 * The outfit-projects migration: it creates the three outfit tables on top of every
 * earlier migration, its constraints refuse the rows the code must never store, deleting
 * a project takes its outfits and jobs with it, and the rollback removes all three.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { FORWARD_MIGRATIONS, createEmptySchema, createTestPool, dropSchema, testSchemaName } from '../support/db';

jest.setTimeout(60_000);

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const UP = readFileSync(resolve(MIGRATIONS_DIR, '261202-outfit-projects.sql'), 'utf8');
const DOWN = readFileSync(resolve(MIGRATIONS_DIR, '261202-outfit-projects.down.sql'), 'utf8');
const BEFORE = FORWARD_MIGRATIONS.slice(
  0,
  FORWARD_MIGRATIONS.findIndex((f) => f.endsWith('261202-outfit-projects.sql')),
);
const TABLES = ['outfit_projects', 'outfit_items', 'outfit_jobs'];

const SCHEMA = testSchemaName('outfit_projects_mig');
let pool: Pool;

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
    [SCHEMA, TABLES],
  );
  return rows.map((r) => r.table_name);
}

async function project(): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO outfit_projects (name, character_key, prompt_start, prompt_swap, prompt_dance,
                                  image_provider, video_provider)
     VALUES ('p', 'outfit/c.png', 'start', 'swap', 'dance', 'muse2api', 'muse2api') RETURNING id`,
  );
  return rows[0].id;
}

async function item(projectId: string, position = 0): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO outfit_items (project_id, position, outfit_key) VALUES ($1, $2, 'outfit/o.png') RETURNING id`,
    [projectId, position],
  );
  return rows[0].id;
}

const INPUT = JSON.stringify({ prompt: 'start', inputs: ['outfit/c.png', 'outfit/o.png'] });

beforeAll(async () => {
  await createEmptySchema(SCHEMA);
  pool = createTestPool(SCHEMA);
});
afterAll(async () => {
  await pool.end();
  await dropSchema(SCHEMA);
});

describe('forward', () => {
  let projectId: string;
  let itemId: string;

  beforeAll(async () => {
    await fresh();
    await pool.query(UP);
    projectId = await project();
    itemId = await item(projectId);
  });

  it('creates the three tables with the defaults the API relies on', async () => {
    expect(await presentTables()).toEqual(['outfit_items', 'outfit_jobs', 'outfit_projects']);
    const { rows } = await pool.query(
      `SELECT video_seconds, video_size, transition, background_key FROM outfit_projects WHERE id = $1`,
      [projectId],
    );
    expect(rows).toEqual([{ video_seconds: 8, video_size: '720x1280', transition: null, background_key: null }]);
    const { rows: job } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input)
       VALUES ($1, $2, 'image', 'muse2api', $3) RETURNING state, attempts`,
      [projectId, itemId, INPUT],
    );
    expect(job).toEqual([{ state: 'pending', attempts: 0 }]);
  });

  it('accepts a full job lifecycle: claimed, then done with an output', async () => {
    const { rows } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'frame', $3) RETURNING id`,
      [projectId, itemId, JSON.stringify({ cut_seconds: 5.5 })],
    );
    const id = rows[0].id;
    await pool.query(
      `UPDATE outfit_jobs SET state = 'running', claim = gen_random_uuid(),
              lease_expires_at = now() + interval '10 min', attempts = attempts + 1 WHERE id = $1`,
      [id],
    );
    await pool.query(
      `UPDATE outfit_jobs SET state = 'done', claim = NULL, lease_expires_at = NULL,
              output_key = 'outfit/f.png', output_meta = '{"mime":"image/png"}' WHERE id = $1`,
      [id],
    );
    const { rows: done } = await pool.query(`SELECT state, attempts FROM outfit_jobs WHERE id = $1`, [id]);
    expect(done).toEqual([{ state: 'done', attempts: 1 }]);
  });

  it('accepts a concat job with no item and no provider', async () => {
    await pool.query(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'concat', $2)`, [
      projectId,
      JSON.stringify({ transition: 'flash', clips: [] }),
    ]);
  });

  it('refuses a kind nobody defined', async () => {
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'audio', $3)`, [
        projectId,
        itemId,
        INPUT,
      ]),
    ).toMatch(/outfit_jobs_kind_check/);
  });

  it('refuses a state nobody defined', async () => {
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, input, state) VALUES ($1, $2, 'frame', $3, 'queued')`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_state_check/);
  });

  it('refuses a running job without a claim and lease', async () => {
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, input, state) VALUES ($1, $2, 'frame', $3, 'running')`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_claim_check/);
  });

  it('refuses a running job with a claim but no lease', async () => {
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, input, state, claim)
         VALUES ($1, $2, 'frame', $3, 'running', gen_random_uuid())`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_claim_check/);
  });

  it('lets a running job go back to pending, then be cancelled, and another one fail', async () => {
    const p = await project();
    const i = await item(p);
    const claimed = `UPDATE outfit_jobs SET state = 'running', claim = gen_random_uuid(),
                            lease_expires_at = now() + interval '10 min', attempts = attempts + 1 WHERE id = $1`;
    const { rows } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'video', 'm', $3) RETURNING id`,
      [p, i, INPUT],
    );
    const id = rows[0].id;
    await pool.query(claimed, [id]);
    // An expired lease or a retryable failure hands the job back.
    await pool.query(`UPDATE outfit_jobs SET state = 'pending', claim = NULL, lease_expires_at = NULL WHERE id = $1`, [id]);
    await pool.query(claimed, [id]);
    await pool.query(`UPDATE outfit_jobs SET state = 'cancelled', claim = NULL, lease_expires_at = NULL WHERE id = $1`, [
      id,
    ]);
    const { rows: other } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'video', 'm', $3) RETURNING id`,
      [p, i, INPUT],
    );
    await pool.query(claimed, [other[0].id]);
    await pool.query(
      `UPDATE outfit_jobs SET state = 'failed', claim = NULL, lease_expires_at = NULL, error = 'task failed' WHERE id = $1`,
      [other[0].id],
    );
    const { rows: states } = await pool.query(
      `SELECT state, attempts FROM outfit_jobs WHERE id = ANY($1) ORDER BY created_at`,
      [[id, other[0].id]],
    );
    expect(states).toEqual([
      { state: 'cancelled', attempts: 2 },
      { state: 'failed', attempts: 1 },
    ]);
  });

  it('refuses a second open job of one kind on one outfit, and allows one after the first closes', async () => {
    const p = await project();
    const i = await item(p);
    const { rows } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'image', 'm', $3) RETURNING id`,
      [p, i, INPUT],
    );
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'image', 'm', $3)`, [
        p,
        i,
        INPUT,
      ]),
    ).toMatch(/outfit_jobs_one_open_idx/);
    // Another kind on the same outfit is a different queue.
    await pool.query(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'frame', $3)`, [p, i, INPUT]);
    await pool.query(`UPDATE outfit_jobs SET state = 'failed' WHERE id = $1`, [rows[0].id]);
    await pool.query(`INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'image', 'm', $3)`, [
      p,
      i,
      INPUT,
    ]);
  });

  it('refuses a second open concat job of one project', async () => {
    const p = await project();
    await pool.query(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'concat', $2)`, [p, INPUT]);
    expect(await rejects(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'concat', $2)`, [p, INPUT])).toMatch(
      /outfit_jobs_one_open_concat_idx/,
    );
  });

  it('refuses a job whose outfit belongs to another project', async () => {
    const other = await project();
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'frame', $3)`, [
        other,
        itemId,
        INPUT,
      ]),
    ).toMatch(/outfit_jobs_item_fkey/);
  });

  it('refuses a claim left on a job that is no longer running', async () => {
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, input, state, claim, lease_expires_at)
         VALUES ($1, $2, 'frame', $3, 'failed', gen_random_uuid(), now())`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_claim_check/);
  });

  it('refuses a done job without an output key', async () => {
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, input, state) VALUES ($1, $2, 'frame', $3, 'done')`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_output_check/);
  });

  it('refuses a concat job tied to an outfit, and an outfit job with no outfit', async () => {
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'concat', $3)`, [
        projectId,
        itemId,
        INPUT,
      ]),
    ).toMatch(/outfit_jobs_item_check/);
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'frame', $2)`, [projectId, INPUT]),
    ).toMatch(/outfit_jobs_item_check/);
  });

  it('refuses a generation without a provider, and an ffmpeg job with one', async () => {
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'video', $3)`, [
        projectId,
        itemId,
        INPUT,
      ]),
    ).toMatch(/outfit_jobs_provider_check/);
    expect(
      await rejects(
        `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'frame', 'muse2api', $3)`,
        [projectId, itemId, INPUT],
      ),
    ).toMatch(/outfit_jobs_provider_check/);
  });

  it('keeps the provider task id of a video job, so a reclaimed job resumes it instead of paying again', async () => {
    const { rows } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input, state, provider_task_id)
       VALUES ($1, $2, 'video', 'muse2api', $3, 'cancelled', 'task_0001') RETURNING provider_task_id`,
      [projectId, itemId, INPUT],
    );
    expect(rows).toEqual([{ provider_task_id: 'task_0001' }]);
    const { rows: none } = await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input, state)
       VALUES ($1, $2, 'video', 'muse2api', $3, 'cancelled') RETURNING provider_task_id`,
      [projectId, itemId, INPUT],
    );
    expect(none).toEqual([{ provider_task_id: null }]);
  });

  it('refuses a provider task id on any kind but video, and an empty or overlong one', async () => {
    for (const [kind, provider] of [
      ['image', 'muse2api'],
      ['frame', null],
    ] as const) {
      expect(
        await rejects(
          `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input, state, provider_task_id)
           VALUES ($1, $2, $3, $4, $5, 'cancelled', 'task_0001')`,
          [projectId, itemId, kind, provider, INPUT],
        ),
      ).toMatch(/outfit_jobs_provider_task_check/);
    }
    for (const taskId of ['', 'x'.repeat(201)]) {
      expect(
        await rejects(
          `INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input, state, provider_task_id)
           VALUES ($1, $2, 'video', 'muse2api', $3, 'cancelled', $4)`,
          [projectId, itemId, INPUT, taskId],
        ),
      ).toMatch(/outfit_jobs_provider_task_check/);
    }
  });

  it('refuses an input that is not an object', async () => {
    expect(
      await rejects(`INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'frame', '[]')`, [
        projectId,
        itemId,
      ]),
    ).toMatch(/outfit_jobs_input_check/);
  });

  it('refuses a transition other than cut or flash', async () => {
    expect(await rejects(`UPDATE outfit_projects SET transition = 'fade' WHERE id = $1`, [projectId])).toMatch(
      /outfit_projects_transition_check/,
    );
    await pool.query(`UPDATE outfit_projects SET transition = 'flash' WHERE id = $1`, [projectId]);
  });

  it('refuses a cut at or before the start of the video', async () => {
    expect(await rejects(`UPDATE outfit_items SET cut_seconds = 0 WHERE id = $1`, [itemId])).toMatch(
      /outfit_items_cut_seconds_check/,
    );
  });

  it('refuses two outfits at one position of a project, and a negative position', async () => {
    expect(
      await rejects(`INSERT INTO outfit_items (project_id, position, outfit_key) VALUES ($1, 0, 'x')`, [projectId]),
    ).toMatch(/outfit_items_position_key/);
    expect(
      await rejects(`INSERT INTO outfit_items (project_id, position, outfit_key) VALUES ($1, -1, 'x')`, [projectId]),
    ).toMatch(/outfit_items_position_check/);
  });

  it('deletes the outfits and every job with their project', async () => {
    const p = await project();
    const i = await item(p);
    await pool.query(`INSERT INTO outfit_jobs (project_id, item_id, kind, provider, input) VALUES ($1, $2, 'image', 'm', $3)`, [
      p,
      i,
      INPUT,
    ]);
    await pool.query(`INSERT INTO outfit_jobs (project_id, kind, input) VALUES ($1, 'concat', $2)`, [p, INPUT]);
    await pool.query(`DELETE FROM outfit_projects WHERE id = $1`, [p]);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM outfit_items WHERE project_id = $1)::int AS items,
              (SELECT count(*) FROM outfit_jobs WHERE project_id = $1)::int AS jobs`,
      [p],
    );
    expect(rows).toEqual([{ items: 0, jobs: 0 }]);
  });

  it('deletes the jobs of an outfit with the outfit, and leaves the other outfits alone', async () => {
    const p = await project();
    const gone = await item(p, 0);
    const kept = await item(p, 1);
    await pool.query(
      `INSERT INTO outfit_jobs (project_id, item_id, kind, input) VALUES ($1, $2, 'frame', $4), ($1, $3, 'frame', $4)`,
      [p, gone, kept, INPUT],
    );
    await pool.query(`DELETE FROM outfit_items WHERE id = $1`, [gone]);
    const { rows } = await pool.query(`SELECT item_id FROM outfit_jobs WHERE project_id = $1`, [p]);
    expect(rows).toEqual([{ item_id: kept }]);
  });
});

describe('rollback', () => {
  beforeEach(async () => {
    await fresh();
    await pool.query(UP);
  });

  it('drops all three tables, with rows in them, and leaves the earlier schema intact', async () => {
    const p = await project();
    await item(p);
    await pool.query(DOWN);
    expect(await presentTables()).toEqual([]);
    const { rows } = await pool.query(`SELECT to_regclass('product_matches') IS NOT NULL AS kept`);
    expect(rows).toEqual([{ kept: true }]);
  });

  it('applies forward again after a rollback', async () => {
    await pool.query(DOWN);
    await pool.query(UP);
    expect(await presentTables()).toEqual(['outfit_items', 'outfit_jobs', 'outfit_projects']);
  });
});
