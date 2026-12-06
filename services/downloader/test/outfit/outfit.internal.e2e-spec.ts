/**
 * The host worker's routes: claim, inputs, result, heartbeat, lease expiry and the attempt
 * limit, and a cancel while the worker is running. Everything a worker does here uses only
 * `/internal/outfit-jobs` and the shared API key.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testSchemaName } from '../support/db';
import {
  authed,
  chainOf,
  claim,
  completeSegment,
  createProject,
  dash,
  JPEG,
  MP4,
  outfitHarness,
  PNG,
  postResult,
  produce,
  run,
} from './outfit-harness';

jest.setTimeout(60_000);

const h = outfitHarness(testSchemaName('outfit_internal_e2e'));
const worker = (path: string) => `/internal/outfit-jobs${path}`;
const OTHER_CLAIM = '00000000-0000-4000-8000-000000000001';

async function row(id: string) {
  return (await h.pool.query('SELECT * FROM outfit_jobs WHERE id = $1', [id])).rows[0];
}

/** Every file under `outfit/<project>/<job>/`, to see what a result left behind. */
async function outputFiles(projectId: string, jobId: string): Promise<string[]> {
  try {
    const dir = join(h.dataDir, 'outfit', projectId, jobId);
    return (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** The first image of a project with a background, with an outfit wired in too: three inputs. */
async function queueImage() {
  const p = await createProject(h, { background: true });
  const c = chainOf(p);
  const image = c.segments[0]!.image.id;
  expect((await dash(h, 'post', `/projects/${p.id}/edges`).send({ source_id: c.outfits[0]!.id, target_id: image, slot: 'outfit' })).status).toBe(201);
  const job = await run(h, image);
  return { p, job, image };
}

describe('claim', () => {
  it('answers { job: null } with nothing waiting, with or without a body', async () => {
    expect(await claim(h)).toBeNull();
    const bare = await authed(h.http().post(worker('/claim')));
    expect(bare.status).toBe(200);
    expect(bare.body).toEqual({ job: null });
    expect((await authed(h.http().post(worker('/claim'))).send({ kinds: ['nope'] })).status).toBe(400);
  });

  it('claims the oldest waiting job under a 30-minute lease, filtered by kind', async () => {
    const { p, job, image } = await queueImage();
    expect(await claim(h, ['video', 'frame', 'concat'])).toBeNull();
    const claimed = await claim(h, ['image']);
    expect(Object.keys(claimed!).sort()).toEqual(
      ['attempts', 'claim', 'id', 'input', 'input_count', 'kind', 'lease_expires_at', 'node_id', 'project_id', 'provider', 'provider_task_id'],
    );
    expect(claimed).toMatchObject({
      id: job.id,
      kind: 'image',
      provider: 'muse2api',
      project_id: p.id,
      node_id: image,
      input_count: 3,
      attempts: 1,
      input: job.input,
    });
    const r = await row(job.id);
    expect(r.state).toBe('running');
    expect(r.claim).toBe(claimed!.claim);
    const leaseSeconds = (r.lease_expires_at.getTime() - Date.now()) / 1000;
    expect(leaseSeconds).toBeGreaterThan(29 * 60);
    expect(leaseSeconds).toBeLessThanOrEqual(30 * 60 + 5);
    expect(await claim(h)).toBeNull();
  });
});

describe('inputs', () => {
  it('streams each input under the current claim, in order', async () => {
    const { job } = await queueImage();
    const claimed = (await claim(h))!;
    const get = (i: number, c = claimed.claim) =>
      authed(h.http().get(worker(`/${job.id}/inputs/${i}`)).query({ claim: c })).buffer(true);
    const first = await get(0);
    expect(first.status).toBe(200);
    expect(first.headers['content-type']).toBe('image/jpeg');
    expect(first.body).toEqual(JPEG);
    const second = await get(1);
    expect(second.headers['content-type']).toBe('image/png');
    expect(second.body).toEqual(PNG);
    expect((await get(2)).body).toEqual(JPEG); // the background
    expect((await get(3)).status).toBe(404);
    expect((await get(0, OTHER_CLAIM)).status).toBe(409);
    expect((await authed(h.http().get(worker(`/${job.id}/inputs/0`)))).status).toBe(400);
    expect((await h.http().get(worker(`/${job.id}/inputs/0`)).query({ claim: claimed.claim })).status).toBe(401);
  });

  it('refuses an input key outside the job\'s project, whatever the row says', async () => {
    const { job } = await queueImage();
    const other = await createProject(h);
    // A real upload of the other project: well formed, so only the project check can refuse it.
    const foreign = (await h.pool.query(`SELECT upload_key FROM outfit_nodes WHERE project_id = $1 AND type = 'character'`, [other.id]))
      .rows[0].upload_key as string;
    await h.pool.query(`UPDATE outfit_jobs SET input = jsonb_set(input, '{inputs,0}', to_jsonb($2::text)) WHERE id = $1`, [
      job.id,
      foreign,
    ]);
    const claimed = (await claim(h))!;
    const res = await authed(h.http().get(worker(`/${job.id}/inputs/0`)).query({ claim: claimed.claim }));
    expect(res.status).toBe(404);
  });
});

describe('result', () => {
  it('stores the output under outfit/<project>/<job>/ and marks the job done', async () => {
    const { p, job } = await queueImage();
    const claimed = (await claim(h))!;
    const res = await postResult(h, claimed, { meta: { width: 720, height: 1280 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'done', output_meta: { width: 720, height: 1280, mime: 'image/jpeg' } });
    expect(res.body.output_key).toMatch(new RegExp(`^outfit/${p.id}/${job.id}/[0-9a-f-]{36}/output\\.jpg$`));
    const r = await row(job.id);
    expect(r).toMatchObject({ state: 'done', claim: null, lease_expires_at: null, output_key: res.body.output_key });
    expect(await readFile(join(h.dataDir, r.output_key))).toEqual(JPEG);
    // The same claim again is stale: the job is done.
    expect((await postResult(h, claimed)).status).toBe(409);
    expect(await outputFiles(p.id, job.id)).toEqual(['output.jpg']);
  });

  it('answers 409 to a stale claim and keeps no file', async () => {
    const { p, job } = await queueImage();
    await claim(h);
    const res = await postResult(h, { id: job.id, claim: OTHER_CLAIM, kind: 'image' });
    expect(res.status).toBe(409);
    expect((await row(job.id)).state).toBe('running');
    expect(await outputFiles(p.id, job.id)).toEqual([]);
  });

  it('checks the file against the job kind, and a video needs its duration', async () => {
    const p = await createProject(h);
    const segment = chainOf(p).segments[0]!;
    await run(h, segment.image.id);
    const image = (await claim(h, ['image']))!;
    expect((await postResult(h, image, { file: MP4 })).status).toBe(400);
    expect((await postResult(h, image)).status).toBe(200);
    await dash(h, 'post', `/jobs/${image.id}/accept`);
    await run(h, segment.video.id);
    const v = (await claim(h, ['video']))!;
    expect((await postResult(h, v, { file: JPEG })).status).toBe(400);
    expect((await postResult(h, v, { meta: { width: 720 } })).status).toBe(400);
    const badMeta = await authed(h.http().post(worker(`/${v.id}/result`)))
      .field('claim', v.claim)
      .field('meta', '{not json')
      .attach('file', MP4, 'o.mp4');
    expect(badMeta.status).toBe(400);
    expect((await row(v.id)).state).toBe('running');
    expect(await outputFiles(p.id, v.id)).toEqual([]);
  });

  it('records the worker error, cut to 2000 characters', async () => {
    const { job } = await queueImage();
    const claimed = (await claim(h))!;
    const res = await authed(h.http().post(worker(`/${job.id}/result`))).send({ claim: claimed.claim, error: 'x'.repeat(5000) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'failed' });
    const r = await row(job.id);
    expect(r.state).toBe('failed');
    expect(r.error).toHaveLength(2000);
    expect((await authed(h.http().post(worker(`/${job.id}/result`))).send({ claim: claimed.claim, error: 'again' })).status).toBe(409);
  });

  it('refuses a result for a malformed job id and still frees the uploaded file', async () => {
    const res = await authed(h.http().post(worker('/not-a-uuid/result')))
      .field('claim', OTHER_CLAIM)
      .attach('file', MP4, 'o.mp4');
    expect(res.status).toBe(400);
    // The harness checks multer's temp directory is empty after every test.
  });

  it('answers 404 for an unknown job', async () => {
    const res = await authed(h.http().post(worker('/00000000-0000-4000-8000-000000000000/result'))).send({
      claim: OTHER_CLAIM,
      error: 'x',
    });
    expect(res.status).toBe(404);
  });
});

describe('heartbeat and cancel', () => {
  it('extends the lease under the current claim only', async () => {
    const { job } = await queueImage();
    const claimed = (await claim(h))!;
    await h.pool.query(`UPDATE outfit_jobs SET lease_expires_at = now() + interval '1 minute' WHERE id = $1`, [job.id]);
    const res = await authed(h.http().post(worker(`/${job.id}/heartbeat`))).send({ claim: claimed.claim });
    expect(res.status).toBe(200);
    expect(new Date(res.body.lease_expires_at).getTime() - Date.now()).toBeGreaterThan(29 * 60 * 1000);
    expect((await authed(h.http().post(worker(`/${job.id}/heartbeat`))).send({ claim: OTHER_CLAIM })).status).toBe(409);
  });

  it('a job cancelled while running: heartbeat answers 409, the result is accepted and dropped', async () => {
    const { p, job } = await queueImage();
    const claimed = (await claim(h))!;
    expect((await dash(h, 'post', `/jobs/${job.id}/cancel`)).body.state).toBe('cancelled');
    const r = await row(job.id);
    expect(r).toMatchObject({ state: 'cancelled', claim: null, lease_expires_at: null });

    expect((await authed(h.http().post(worker(`/${job.id}/heartbeat`))).send({ claim: claimed.claim })).status).toBe(409);
    expect((await authed(h.http().get(worker(`/${job.id}/inputs/0`)).query({ claim: claimed.claim }))).status).toBe(409);
    const res = await postResult(h, claimed);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'cancelled' });
    expect((await row(job.id)).output_key).toBeNull();
    expect(await outputFiles(p.id, job.id)).toEqual([]);
    const err = await authed(h.http().post(worker(`/${job.id}/result`))).send({ claim: claimed.claim, error: 'late' });
    expect(err.body).toEqual({ state: 'cancelled' });
    expect((await row(job.id)).error).toBeNull();
  });
});

describe('lease and attempts', () => {
  const expire = (id: string) =>
    h.pool.query(`UPDATE outfit_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);

  it('reclaims a job whose lease ran out under a new claim; the old claim is stale', async () => {
    const { job } = await queueImage();
    const first = (await claim(h))!;
    expect(await claim(h)).toBeNull(); // still leased
    await expire(job.id);
    const second = (await claim(h))!;
    expect(second.id).toBe(job.id);
    expect(second.claim).not.toBe(first.claim);
    expect(second.attempts).toBe(2);
    expect((await postResult(h, first)).status).toBe(409);
    expect((await postResult(h, second)).status).toBe(200);
  });

  it('fails a job on its third expired lease instead of claiming it again', async () => {
    const { job } = await queueImage();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const c = (await claim(h))!;
      expect(c.attempts).toBe(attempt);
      await expire(job.id);
    }
    expect(await claim(h)).toBeNull();
    const r = await row(job.id);
    expect(r).toMatchObject({ state: 'failed', claim: null, attempts: 3 });
    expect(r.error).toContain('3 attempts');
    // The node is free for a new job.
    expect((await dash(h, 'post', `/nodes/${r.node_id}/run`)).status).toBe(201);
  });
});

describe('provider task id', () => {
  const expire = (id: string) =>
    h.pool.query(`UPDATE outfit_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
  const report = (id: string, body: Record<string, unknown>) =>
    authed(h.http().post(worker(`/${id}/provider-task`))).send(body);

  /** A video job of the first segment, waiting. */
  async function queueVideo() {
    const p = await createProject(h, { outfits: 1 });
    const segment = chainOf(p).segments[0]!;
    await produce(h, segment.image.id, 'image');
    const job = await run(h, segment.video.id);
    return { p, job };
  }

  it('is stored under the current claim and handed out again with the job after its lease runs out', async () => {
    const { job } = await queueVideo();
    const first = (await claim(h, ['video']))!;
    expect(first).toMatchObject({ id: job.id, provider_task_id: null });

    const res = await report(job.id, { claim: first.claim, task_id: 'task_00000000000000a1' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ provider_task_id: 'task_00000000000000a1' });
    expect((await row(job.id)).provider_task_id).toBe('task_00000000000000a1');
    // The same id again (a resend after a lost answer) is fine.
    expect((await report(job.id, { claim: first.claim, task_id: 'task_00000000000000a1' })).status).toBe(200);

    await expire(job.id);
    const second = (await claim(h))!;
    expect(second).toMatchObject({ id: job.id, attempts: 2, provider_task_id: 'task_00000000000000a1' });
    expect(second.claim).not.toBe(first.claim);
    // Still there once the job is done: the history says which paid task it came from.
    expect((await postResult(h, second)).body.state).toBe('done');
    expect((await row(job.id)).provider_task_id).toBe('task_00000000000000a1');
  });

  it('is refused (409, nothing stored) from anyone but the claim holder', async () => {
    const { job } = await queueVideo();
    // Waiting, not claimed by anyone yet.
    expect((await report(job.id, { claim: OTHER_CLAIM, task_id: 'task_x' })).status).toBe(409);
    const first = (await claim(h, ['video']))!;
    expect((await report(job.id, { claim: OTHER_CLAIM, task_id: 'task_x' })).status).toBe(409);
    // A worker whose lease ran out and whose job went to another one.
    await expire(job.id);
    const second = (await claim(h))!;
    expect((await report(job.id, { claim: first.claim, task_id: 'task_x' })).status).toBe(409);
    expect((await row(job.id)).provider_task_id).toBeNull();
    // A cancelled job keeps none either.
    expect((await dash(h, 'post', `/jobs/${job.id}/cancel`)).status).toBe(200);
    expect((await report(job.id, { claim: second.claim, task_id: 'task_x' })).status).toBe(409);
    expect((await row(job.id)).provider_task_id).toBeNull();
  });

  it('never replaces a task id the job already holds', async () => {
    const { job } = await queueVideo();
    const c = (await claim(h, ['video']))!;
    expect((await report(job.id, { claim: c.claim, task_id: 'task_first' })).status).toBe(200);
    expect((await report(job.id, { claim: c.claim, task_id: 'task_second' })).status).toBe(409);
    expect((await row(job.id)).provider_task_id).toBe('task_first');
  });

  it('is only for video jobs, validates the body, and answers 404 for an unknown job', async () => {
    const { job: image } = await queueImage();
    const c = (await claim(h, ['image']))!;
    expect((await report(image.id, { claim: c.claim, task_id: 'task_x' })).status).toBe(409);
    expect((await row(image.id)).provider_task_id).toBeNull();
    for (const body of [
      { claim: c.claim },
      { claim: c.claim, task_id: '' },
      { claim: c.claim, task_id: 'x'.repeat(201) },
      { claim: c.claim, task_id: 'task x' },
      { claim: 'nope', task_id: 'task_x' },
      { claim: c.claim, task_id: 'task_x', extra: 1 },
    ]) {
      expect((await report(image.id, body)).status).toBe(400);
    }
    expect((await report('00000000-0000-4000-8000-0000000000ff', { claim: c.claim, task_id: 'task_x' })).status).toBe(404);
  });

  it('needs the API key', async () => {
    const res = await h.http().post(worker('/00000000-0000-4000-8000-0000000000ff/provider-task')).send({});
    expect(res.status).toBe(401);
  });
});

describe('a whole project through the worker routes', () => {
  it('runs image, video, frame and join jobs using only /internal and the API key', async () => {
    const p = await createProject(h, { outfits: 2 });
    const c = chainOf(p);
    await completeSegment(h, c.segments[0]!, 5);
    await completeSegment(h, c.segments[1]!, 4);
    await completeSegment(h, c.segments[2]!);
    await dash(h, 'patch', `/nodes/${c.concat.id}`).send({ transition: 'cut' });
    await run(h, c.concat.id);
    const join = (await claim(h, ['concat']))!;
    expect(join.input_count).toBe(3);
    for (let i = 0; i < join.input_count; i++) {
      const res = await authed(h.http().get(worker(`/${join.id}/inputs/${i}`)).query({ claim: join.claim })).buffer(true);
      expect(res.headers['content-type']).toBe('video/mp4');
      expect(res.body).toEqual(MP4);
    }
    const done = await postResult(h, join, { meta: { duration: 13 } });
    expect(done.body.state).toBe('done');
    expect(await claim(h)).toBeNull();
  });
});
