/**
 * The dashboard side of the outfit tool on graphs: the seeded chain and uploads, node and edge
 * routes with the server's slot rules, Run and its 409s, choosing a variant and the downstream
 * reset, cuts, clip order, delete, cancel and the signed media links. The worker is driven
 * through its real internal routes (see outfit-harness.ts).
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testSchemaName } from '../support/db';
import { FIRST_FRAME_PREFIX, PROMPT_DEFAULTS } from '../../src/outfit/default-prompts';
import {
  API_KEY,
  authed,
  chainOf,
  claim,
  completeSegment,
  createProject,
  cutAt,
  dash,
  JPEG,
  MP4,
  outfitHarness,
  PNG,
  postResult,
  produce,
  run,
  runNext,
  WEBP,
  type ProjectView,
} from './outfit-harness';

jest.setTimeout(60_000);

const h = outfitHarness(testSchemaName('outfit_e2e'));

const detail = async (id: string): Promise<ProjectView> => (await dash(h, 'get', `/projects/${id}`)).body;
const nodeOf = async (projectId: string, nodeId: string) => (await detail(projectId)).nodes.find((n) => n.id === nodeId)!;
const outputKey = async (jobId: string): Promise<string> =>
  (await h.pool.query('SELECT output_key FROM outfit_jobs WHERE id = $1', [jobId])).rows[0].output_key;
const uploadKeyOf = async (nodeId: string): Promise<string> =>
  (await h.pool.query('SELECT upload_key FROM outfit_nodes WHERE id = $1', [nodeId])).rows[0].upload_key;
const jobState = async (jobId: string): Promise<string> =>
  (await h.pool.query('SELECT state FROM outfit_jobs WHERE id = $1', [jobId])).rows[0].state;
const count = async (table: string): Promise<number> => (await h.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const edge = (projectId: string, source_id: string, target_id: string, slot: string) =>
  dash(h, 'post', `/projects/${projectId}/edges`).send({ source_id, target_id, slot });
const addNode = (projectId: string, body: Record<string, unknown>) => dash(h, 'post', `/projects/${projectId}/nodes`).send(body);
const edgeId = (p: ProjectView, source: string, target: string) =>
  p.edges.find((e) => e.source_id === source && e.target_id === target)!.id;

/** Every file under the data dir, as storage keys. */
async function storedKeys(): Promise<string[]> {
  const entries = await readdir(h.dataDir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(h.dataDir.length + 1)).sort();
}

describe('projects', () => {
  it('seeds the original-outfit segment, one swap segment per outfit and a join (no background)', async () => {
    const p = await createProject(h, { outfits: 2 });
    expect(p).toMatchObject({ name: 'Dance test', image_provider: 'muse2api', video_provider: 'muse2api', video_seconds: 8, video_size: '720x1280' });
    expect(p.nodes).toHaveLength(3 + 8 + 1);
    expect(p.edges).toHaveLength(13);
    const c = chainOf(p);
    expect(c.background).toBeUndefined();
    expect(c.segments).toHaveLength(3);
    expect(c.segments.map((s) => s.image.prompt)).toEqual([PROMPT_DEFAULTS.start_original, PROMPT_DEFAULTS.swap, PROMPT_DEFAULTS.swap]);
    for (const s of c.segments) {
      expect(s.video.prompt).toBe(PROMPT_DEFAULTS.dance);
      expect(s.video.prompt!.startsWith(FIRST_FRAME_PREFIX)).toBe(true);
    }
    expect(c.segments.map((s) => s.frame !== undefined)).toEqual([true, true, false]);
    const clips = p.edges.filter((e) => e.target_id === c.concat.id).sort((a, b) => a.position - b.position);
    expect(clips.map((e) => e.source_id)).toEqual([c.segments[0]!.frame!.id, c.segments[1]!.frame!.id, c.segments[2]!.video.id]);
    expect(clips.map((e) => e.position)).toEqual([0, 1, 2]);
    expect(c.concat).toMatchObject({ transition: null, output_job_id: null });
    expect(p.jobs).toEqual([]);

    // Uploads are named after their node; the type comes from the bytes (outfit 2 is a WebP sent as .png).
    expect(await uploadKeyOf(c.character.id)).toBe(`outfit/${p.id}/uploads/${c.character.id}.jpg`);
    expect(await uploadKeyOf(c.outfits[0]!.id)).toBe(`outfit/${p.id}/uploads/${c.outfits[0]!.id}.png`);
    expect(await uploadKeyOf(c.outfits[1]!.id)).toBe(`outfit/${p.id}/uploads/${c.outfits[1]!.id}.webp`);
    expect(await readFile(join(h.dataDir, await uploadKeyOf(c.character.id)))).toEqual(JPEG);
    expect(await readFile(join(h.dataDir, await uploadKeyOf(c.outfits[1]!.id)))).toEqual(WEBP);
    expect((await h.pool.query('SELECT upload_key FROM outfit_nodes WHERE upload_key IS NULL')).rowCount).toBe(9);
  });

  it('seeds the background variants when there is a background, wired into the first image only', async () => {
    const p = await createProject(h, { outfits: 2, background: true });
    expect(p.nodes).toHaveLength(4 + 8 + 1);
    const c = chainOf(p);
    expect(c.segments.map((s) => s.image.prompt)).toEqual([PROMPT_DEFAULTS.start_original_bg, PROMPT_DEFAULTS.swap_bg, PROMPT_DEFAULTS.swap_bg]);
    expect(c.segments.every((s) => s.video.prompt === PROMPT_DEFAULTS.dance_bg)).toBe(true);
    expect(p.edges.filter((e) => e.slot === 'background')).toEqual([
      expect.objectContaining({ source_id: c.background!.id, target_id: c.segments[0]!.image.id }),
    ]);
  });

  it('takes the outfits under `outfits[]` as well, in order, but not under both names', async () => {
    const res = await dash(h, 'post', '/projects')
      .field('name', 'x')
      .attach('character', JPEG, 'c.jpg')
      .attach('outfits[]', PNG, 'a.png')
      .attach('outfits[]', WEBP, 'b.webp');
    expect(res.status).toBe(201);
    const c = chainOf(res.body);
    expect(await uploadKeyOf(c.outfits[0]!.id)).toMatch(/\.png$/);
    expect(await uploadKeyOf(c.outfits[1]!.id)).toMatch(/\.webp$/);
    const mixed = await dash(h, 'post', '/projects')
      .field('name', 'x')
      .attach('character', JPEG, 'c.jpg')
      .attach('outfits', PNG, 'a.png')
      .attach('outfits[]', PNG, 'b.png');
    expect(mixed.status).toBe(400);
  });

  it('refuses a file that is not an image, and keeps nothing', async () => {
    const res = await dash(h, 'post', '/projects')
      .field('name', 'x')
      .attach('character', JPEG, 'c.jpg')
      .attach('outfits', Buffer.from('<html>not an image</html>'), 'o.png');
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('outfits[0]');
    expect(await count('outfit_projects')).toBe(0);
    expect(await storedKeys()).toEqual([]);
  });

  it('needs a character, at least one outfit and a name', async () => {
    expect((await dash(h, 'post', '/projects').field('name', 'x').attach('outfits', PNG, 'o.png')).status).toBe(400);
    expect((await dash(h, 'post', '/projects').field('name', 'x').attach('character', JPEG, 'c.jpg')).status).toBe(400);
    expect((await dash(h, 'post', '/projects').attach('character', JPEG, 'c.jpg').attach('outfits', PNG, 'o.png')).status).toBe(400);
  });

  it('answers 413 for an image over OUTFIT_UPLOAD_MAX_BYTES', async () => {
    await h.reboot({ OUTFIT_UPLOAD_MAX_BYTES: 1024 });
    const big = Buffer.concat([JPEG, Buffer.alloc(2048)]);
    const res = await dash(h, 'post', '/projects').field('name', 'x').attach('character', big, 'c.jpg').attach('outfits', PNG, 'o.png');
    expect(res.status).toBe(413);
  });

  it('needs the API key on every route', async () => {
    expect((await h.http().get('/api/dashboard/outfit/projects')).status).toBe(401);
    expect((await h.http().get('/api/dashboard/outfit/prompt-defaults')).status).toBe(401);
    expect((await h.http().post('/internal/outfit-jobs/claim').send({})).status).toBe(401);
    expect(API_KEY).toBeTruthy();
  });

  it('lists projects with their node count and returns 404 for an unknown one', async () => {
    const p = await createProject(h, { outfits: 1, background: true });
    const list = await dash(h, 'get', '/projects');
    expect(list.body.items).toEqual([expect.objectContaining({ id: p.id, name: 'Dance test', node_count: 3 + 5 + 1 })]);
    expect((await dash(h, 'get', '/projects/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await dash(h, 'get', '/projects/not-a-uuid')).status).toBe(400);
  });

  it('edits the name and providers; a queued job keeps its provider', async () => {
    const p = await createProject(h);
    const queued = await run(h, chainOf(p).segments[0]!.image.id);
    const res = await dash(h, 'patch', `/projects/${p.id}`).send({ name: 'Renamed', image_provider: 'veo' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', image_provider: 'veo' });
    expect((await detail(p.id)).jobs.find((j) => j.id === queued.id)).toMatchObject({ provider: 'muse2api' });
    expect((await dash(h, 'patch', `/projects/${p.id}`).send({})).status).toBe(400);
    expect((await dash(h, 'patch', `/projects/${p.id}`).send({ image_provider: 'Bad Id!' })).status).toBe(400);
    // Prompts live on nodes now.
    expect((await dash(h, 'patch', `/projects/${p.id}`).send({ prompt_start: 'x' })).status).toBe(400);
  });

  it('deletes the rows and every file of the project', async () => {
    const p = await createProject(h, { background: true });
    await completeSegment(h, chainOf(p).segments[0]!, 4);
    expect(await storedKeys()).toHaveLength(4 + 3);
    const res = await dash(h, 'delete', `/projects/${p.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, files: 4 + 3 });
    for (const table of ['outfit_projects', 'outfit_nodes', 'outfit_edges', 'outfit_jobs']) expect(await count(table)).toBe(0);
    expect(await storedKeys()).toEqual([]);
    expect((await dash(h, 'delete', `/projects/${p.id}`)).status).toBe(404);
  });

  it('answers the default prompts by name', async () => {
    const res = await dash(h, 'get', '/prompt-defaults');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(PROMPT_DEFAULTS);
  });
});

describe('nodes', () => {
  it('adds a work node with the default prompt for an unwired node, or the given one', async () => {
    const plain = await createProject(h, { outfits: 1 });
    const image = await addNode(plain.id, { type: 'image', x: 10.5, y: -20 });
    expect(image.status).toBe(201);
    expect(image.body).toEqual({ node: expect.objectContaining({ type: 'image', x: 10.5, y: -20, prompt: PROMPT_DEFAULTS.swap }), reset: [] });
    const bg = await createProject(h, { outfits: 1, background: true });
    expect((await addNode(bg.id, { type: 'video', x: 0, y: 0 })).body.node.prompt).toBe(PROMPT_DEFAULTS.dance_bg);
    expect((await addNode(bg.id, { type: 'image', x: 0, y: 0, prompt: 'Mine' })).body.node.prompt).toBe('Mine');
    expect((await addNode(bg.id, { type: 'frame', x: 0, y: 0 })).body.node).toMatchObject({ type: 'frame', prompt: null });
    expect((await addNode(bg.id, { type: 'concat', x: 0, y: 0 })).body.node).toMatchObject({ type: 'concat', transition: null });
  });

  it('validates a new work node', async () => {
    const p = await createProject(h, { outfits: 1 });
    for (const body of [
      { type: 'frame', x: 0, y: 0, prompt: 'no' },
      { type: 'image', x: 'abc', y: 0 },
      { type: 'image', x: 1e12, y: 0 },
      { type: 'image', y: 0 },
      { type: 'nope', x: 0, y: 0 },
      { type: 'image', x: 0, y: 0, extra: 1 },
      // An input node needs its image, sent as multipart.
      { type: 'outfit', x: 0, y: 0 },
    ]) {
      expect({ body, status: (await addNode(p.id, body)).status }).toEqual({ body, status: 400 });
    }
    expect((await addNode('00000000-0000-4000-8000-000000000000', { type: 'image', x: 0, y: 0 })).status).toBe(404);
  });

  it('adds an input node from a multipart upload, stored under its node id', async () => {
    const p = await createProject(h, { outfits: 1 });
    const res = await dash(h, 'post', `/projects/${p.id}/nodes`).field('type', 'outfit').field('x', '12.5').field('y', '-3').attach('file', PNG, 'o.png');
    expect(res.status).toBe(201);
    expect(res.body.node).toMatchObject({ type: 'outfit', x: 12.5, y: -3, prompt: null });
    const key = await uploadKeyOf(res.body.node.id);
    expect(key).toBe(`outfit/${p.id}/uploads/${res.body.node.id}.png`);
    expect(await readFile(join(h.dataDir, key))).toEqual(PNG);
  });

  it('answers 413 for a node image over OUTFIT_UPLOAD_MAX_BYTES, and keeps nothing', async () => {
    const p = await createProject(h, { outfits: 1 });
    await h.reboot({ OUTFIT_UPLOAD_MAX_BYTES: 1024 });
    const before = await storedKeys();
    const big = Buffer.concat([PNG, Buffer.alloc(2048)]);
    const res = await dash(h, 'post', `/projects/${p.id}/nodes`).field('type', 'outfit').field('x', '0').field('y', '0').attach('file', big, 'o.png');
    expect(res.status).toBe(413);
    expect(await storedKeys()).toEqual(before);
  });

  it('refuses a bad input node and keeps no file', async () => {
    const p = await createProject(h, { outfits: 1 });
    const before = await storedKeys();
    const post = (projectId: string) => dash(h, 'post', `/projects/${projectId}/nodes`);
    expect((await post(p.id).field('type', 'outfit').field('x', '0').field('y', '0')).status).toBe(400); // no file
    expect((await post(p.id).field('type', 'outfit').field('x', '0').field('y', '0').attach('file', Buffer.from('nope'), 'o.png')).status).toBe(400);
    for (const x of ['NaN', 'Infinity', '', 'abc']) {
      expect((await post(p.id).field('type', 'outfit').field('x', x).field('y', '0').attach('file', PNG, 'o.png')).status).toBe(400);
    }
    expect((await post(p.id).field('type', 'image').field('x', '0').field('y', '0').attach('file', PNG, 'o.png')).status).toBe(400);
    expect((await post('00000000-0000-4000-8000-000000000000').field('type', 'outfit').field('x', '0').field('y', '0').attach('file', PNG, 'o.png')).status).toBe(404);
    expect(await storedKeys()).toEqual(before);
  });

  it('moves a node and edits a prompt or transition without resetting anything', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const done = await completeSegment(h, c.segments[0]!, 5);
    const pending = await run(h, c.segments[1]!.image.id);
    const before = (await detail(p.id)).nodes;

    const moved = await dash(h, 'patch', `/nodes/${c.segments[0]!.image.id}`).send({ x: 99, y: 7, prompt: 'Edited' });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({ node: expect.objectContaining({ x: 99, y: 7, prompt: 'Edited', output_job_id: done.image }), reset: [] });
    expect((await dash(h, 'patch', `/nodes/${c.concat.id}`).send({ transition: 'flash' })).body.node.transition).toBe('flash');
    const after = (await detail(p.id)).nodes;
    expect(after.map((n) => [n.id, n.output_job_id, n.cut_seconds])).toEqual(before.map((n) => [n.id, n.output_job_id, n.cut_seconds]));
    expect(await jobState(pending.id)).toBe('pending');
    // The queued job keeps the prompt it was given.
    expect((await detail(p.id)).jobs.find((j) => j.id === pending.id)!.input.prompt).toBe(PROMPT_DEFAULTS.swap);
  });

  it('validates a node edit', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const patch = (id: string, body: unknown) => dash(h, 'patch', `/nodes/${id}`).send(body as object);
    expect((await patch(c.segments[0]!.frame!.id, { prompt: 'x' })).status).toBe(400);
    expect((await patch(c.segments[0]!.image.id, { transition: 'cut' })).status).toBe(400);
    expect((await patch(c.concat.id, { transition: 'zoom' })).status).toBe(400);
    expect((await patch(c.concat.id, { x: 'far' })).status).toBe(400);
    expect((await patch(c.concat.id, {})).status).toBe(400);
    expect((await patch(c.segments[0]!.image.id, { prompt: 'x'.repeat(20_001) })).status).toBe(400);
    expect((await patch(c.segments[0]!.image.id, { prompt: 'a\u0000b' })).status).toBe(400);
    expect((await dash(h, 'patch', `/projects/${p.id}`).send({ name: 'a\u0000b' })).status).toBe(400);
    expect((await patch('00000000-0000-4000-8000-000000000000', { x: 1 })).status).toBe(404);
  });
});

describe('edge rules', () => {
  it('accepts the slot table: frame, image or character as subject, outfit, background, clips', async () => {
    const p = await createProject(h, { outfits: 1, background: true });
    const c = chainOf(p);
    const x = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    const y = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    expect((await edge(p.id, c.segments[0]!.image.id, x, 'subject')).status).toBe(201); // image as subject
    expect((await edge(p.id, c.segments[0]!.frame!.id, y, 'subject')).status).toBe(201); // frame as subject
    expect((await edge(p.id, c.outfits[0]!.id, y, 'outfit')).status).toBe(201);
    expect((await edge(p.id, c.background!.id, y, 'background')).status).toBe(201);
    const res = await edge(p.id, c.segments[0]!.video.id, c.concat.id, 'clip');
    expect(res.status).toBe(201);
    // A clip goes last.
    expect(res.body.edge).toMatchObject({ slot: 'clip', position: 2 });
    expect(res.body.reset).toEqual([]);
  });

  it('refuses a wrong source type, a slot the target lacks, an input target, self and another project', async () => {
    const p = await createProject(h, { outfits: 1 });
    const other = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const o = chainOf(other);
    const free = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    for (const [source, target, slot] of [
      [c.outfits[0]!.id, c.segments[0]!.video.id, 'image'], // an outfit into a video
      [c.segments[0]!.video.id, free, 'subject'], // a video is no subject
      [c.character.id, free, 'outfit'], // a character is no outfit
      [c.character.id, c.segments[0]!.video.id, 'subject'], // a video has no subject slot
      [free, c.character.id, 'subject'], // an input node has no slots
      [free, free, 'subject'], // self
      [o.character.id, free, 'subject'], // a source in another project
      [c.character.id, o.segments[0]!.image.id, 'subject'], // a target in another project
      [c.character.id, free, 'nope'],
    ]) {
      const res = await edge(p.id, source!, target!, slot!);
      expect({ source, target, slot, status: res.status }).toEqual({ source, target, slot, status: 400 });
    }
    expect(await count('outfit_edges')).toBe(2 * 8);
  });

  it('refuses a second edge on a single slot, the same clip twice, and a cycle (409)', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    // The first image already has its subject.
    expect((await edge(p.id, c.character.id, c.segments[1]!.image.id, 'subject')).status).toBe(409);
    expect((await edge(p.id, c.outfits[0]!.id, c.segments[1]!.image.id, 'outfit')).status).toBe(409);
    expect((await edge(p.id, c.segments[0]!.frame!.id, c.concat.id, 'clip')).status).toBe(409);
    // image 1 is downstream of image 0; image 1 cannot become image 0's subject... nor anything upstream.
    const a = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    const v = (await addNode(p.id, { type: 'video', x: 0, y: 0 })).body.node.id;
    const f = (await addNode(p.id, { type: 'frame', x: 0, y: 0 })).body.node.id;
    const b = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    for (const [s, t, slot] of [[a, v, 'image'], [v, f, 'video'], [f, b, 'subject']]) {
      expect((await edge(p.id, s!, t!, slot!)).status).toBe(201);
    }
    const loop = await edge(p.id, b, a, 'subject');
    expect(loop.status).toBe(409);
    expect(loop.body.message).toContain('vòng lặp');
  });

  it('validates the edge body', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    expect((await dash(h, 'post', `/projects/${p.id}/edges`).send({ source_id: c.character.id, slot: 'subject' })).status).toBe(400);
    expect((await dash(h, 'post', `/projects/${p.id}/edges`).send({ source_id: 'x', target_id: c.character.id, slot: 'subject' })).status).toBe(400);
    expect((await edge('00000000-0000-4000-8000-000000000000', c.character.id, c.segments[0]!.image.id, 'subject')).status).toBe(404);
  });
});

describe('run', () => {
  it('starts the original outfit from the character alone, or with the background', async () => {
    const plain = await createProject(h, { outfits: 1 });
    const c = chainOf(plain);
    const job = await run(h, c.segments[0]!.image.id);
    expect(job).toMatchObject({ kind: 'image', provider: 'muse2api', state: 'pending', node_id: c.segments[0]!.image.id });
    expect(job.input).toEqual({ prompt: PROMPT_DEFAULTS.start_original, inputs: [await uploadKeyOf(c.character.id)] });

    const bg = await createProject(h, { outfits: 1, background: true });
    const b = chainOf(bg);
    expect((await run(h, b.segments[0]!.image.id)).input).toEqual({
      prompt: PROMPT_DEFAULTS.start_original_bg,
      inputs: [await uploadKeyOf(b.character.id), await uploadKeyOf(b.background!.id)],
    });
  });

  it('puts an outfit wired into a START between the character and the background', async () => {
    const p = await createProject(h, { outfits: 1, background: true });
    const c = chainOf(p);
    expect((await edge(p.id, c.outfits[0]!.id, c.segments[0]!.image.id, 'outfit')).status).toBe(201);
    expect((await run(h, c.segments[0]!.image.id)).input.inputs).toEqual([
      await uploadKeyOf(c.character.id),
      await uploadKeyOf(c.outfits[0]!.id),
      await uploadKeyOf(c.background!.id),
    ]);
  });

  it('swaps from the cut frame with the outfit, and dances from the chosen image', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const first = await completeSegment(h, c.segments[0]!, 5);
    const swap = await run(h, c.segments[1]!.image.id);
    expect(swap.input).toEqual({ prompt: PROMPT_DEFAULTS.swap, inputs: [await outputKey(first.frame!), await uploadKeyOf(c.outfits[0]!.id)] });
    const image = await runNext(h, 'image');
    await dash(h, 'post', `/jobs/${image}/accept`);
    const video = await run(h, c.segments[1]!.video.id);
    expect(video).toMatchObject({ kind: 'video', provider: 'muse2api' });
    expect(video.input).toEqual({ prompt: PROMPT_DEFAULTS.dance, inputs: [await outputKey(image)], seconds: 8, size: '720x1280' });
  });

  it('refuses with a reason: a source without output, an empty prompt, an open job', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const s0 = c.segments[0]!;
    const refused = async (nodeId: string, text: string) => {
      const res = await dash(h, 'post', `/nodes/${nodeId}/run`);
      expect({ status: res.status, message: res.body.message }).toEqual({ status: 409, message: expect.stringContaining(text) });
    };
    await refused(c.segments[1]!.image.id, 'Cắt frame'); // frame 0 has no frame yet
    await refused(s0.video.id, 'Gen ảnh'); // no image chosen
    await run(h, s0.image.id);
    await refused(s0.image.id, 'đang có một job'); // one open job per node
    await runNext(h, 'image');
    await refused(s0.video.id, 'Gen ảnh'); // done but not chosen
    expect((await dash(h, 'patch', `/nodes/${s0.image.id}`).send({ prompt: '   ' })).status).toBe(200);
    await refused(s0.image.id, 'prompt');
    expect(await count('outfit_jobs')).toBe(1);
  });

  it('two Run presses at once queue one job: the second waits for the first and gets 409', async () => {
    const p = await createProject(h, { outfits: 1 });
    const image = chainOf(p).segments[0]!.image.id;
    // Hold the project's row lock, so both requests are provably in flight together.
    const holder = await h.pool.connect();
    let results: Array<{ status: number }>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM outfit_projects WHERE id = $1 FOR UPDATE', [p.id]);
      const presses = [0, 1].map(() => dash(h, 'post', `/nodes/${image}/run`).then((r) => r));
      // Both are waiting on that lock before it is released.
      for (let waited = 0; ; waited += 20) {
        const { rows } = await h.pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%outfit_projects%for update%'`,
        );
        if (rows[0].n >= 2) break;
        if (waited > 5000) throw new Error(`only ${rows[0].n} request(s) reached the lock`);
        await new Promise((r) => setTimeout(r, 20));
      }
      await holder.query('COMMIT');
      results = await Promise.all(presses);
    } finally {
      holder.release();
    }
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await count('outfit_jobs')).toBe(1);
  });

  it('needs every required slot wired', async () => {
    const p = await createProject(h, { outfits: 1 });
    const image = (await addNode(p.id, { type: 'image', x: 0, y: 0 })).body.node.id;
    const video = (await addNode(p.id, { type: 'video', x: 0, y: 0 })).body.node.id;
    for (const id of [image, video]) {
      const res = await dash(h, 'post', `/nodes/${id}/run`);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('chưa được nối');
    }
  });

  it('runs only image, video and join nodes', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    expect((await dash(h, 'post', `/nodes/${c.segments[0]!.frame!.id}/run`)).status).toBe(400);
    expect((await dash(h, 'post', `/nodes/${c.character.id}/run`)).status).toBe(400);
    expect((await dash(h, 'post', '/nodes/00000000-0000-4000-8000-000000000000/run')).status).toBe(404);
    expect(await count('outfit_jobs')).toBe(0);
  });

  it('joins a frame clip as its video cut and a video clip whole, after a transition is picked', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const joinRefused = async (text: string) => {
      const res = await dash(h, 'post', `/nodes/${c.concat.id}/run`);
      expect({ status: res.status, message: res.body.message }).toEqual({ status: 409, message: expect.stringContaining(text) });
    };
    await joinRefused('Clip 1');
    const first = await completeSegment(h, c.segments[0]!, 5);
    await joinRefused('Clip 2');
    const second = await completeSegment(h, c.segments[1]!);
    await joinRefused('chuyển cảnh');
    await dash(h, 'patch', `/nodes/${c.concat.id}`).send({ transition: 'flash' });
    const job = await run(h, c.concat.id);
    const [v0, v1] = [await outputKey(first.video), await outputKey(second.video)];
    expect(job).toMatchObject({ kind: 'concat', provider: null });
    expect(job.input).toEqual({
      inputs: [v0, v1],
      clips: [
        { video_key: v0, cut_seconds: 5 },
        { video_key: v1, cut_seconds: null },
      ],
      transition: 'flash',
    });
    await joinRefused('đang có một job');
  });
});

describe('choosing a variant', () => {
  it('chooses only a done image, video or join job', async () => {
    const p = await createProject(h, { outfits: 1 });
    const s0 = chainOf(p).segments[0]!;
    const pending = await run(h, s0.image.id);
    expect((await dash(h, 'post', `/jobs/${pending.id}/accept`)).status).toBe(409);
    const job = await claim(h, ['image']);
    const failed = await authed(h.http().post(`/internal/outfit-jobs/${job!.id}/result`)).send({ claim: job!.claim, error: 'boom' });
    expect(failed.body).toEqual({ state: 'failed' });
    expect((await dash(h, 'post', `/jobs/${pending.id}/accept`)).status).toBe(409);
    expect((await dash(h, 'post', '/jobs/00000000-0000-4000-8000-000000000000/accept')).status).toBe(404);
    const { frame } = await completeSegment(h, s0, 3);
    expect((await dash(h, 'post', `/jobs/${frame}/accept`)).status).toBe(409);
  });

  it('refuses a variant built from inputs that are no longer chosen', async () => {
    const p = await createProject(h, { outfits: 2 });
    const c = chainOf(p);
    await completeSegment(h, c.segments[0]!, 5);
    const second = await completeSegment(h, c.segments[1]!);
    // Image 1 was swapped onto the 5 s frame; once the cut moves it is stale, and so is its video.
    await cutAt(h, c.segments[0]!.frame!.id, 2);
    expect((await dash(h, 'post', `/jobs/${second.image}/accept`)).status).toBe(409);
    expect((await dash(h, 'post', `/jobs/${second.video}/accept`)).status).toBe(409);

    // A video made from image A cannot be chosen once image B is chosen, and can again with A.
    const a = await produce(h, c.segments[1]!.image.id, 'image');
    await run(h, c.segments[1]!.video.id);
    const fromA = await runNext(h, 'video');
    await produce(h, c.segments[1]!.image.id, 'image');
    expect((await dash(h, 'post', `/jobs/${fromA}/accept`)).status).toBe(409);
    expect((await dash(h, 'post', `/jobs/${a}/accept`)).status).toBe(200);
    expect((await dash(h, 'post', `/jobs/${fromA}/accept`)).status).toBe(200);
  });

  it('resets exactly what is downstream: outputs and cuts cleared, open jobs cancelled, upstream and siblings kept', async () => {
    const p = await createProject(h, { outfits: 2 });
    const c = chainOf(p);
    const [s0, s1, s2] = c.segments as [typeof c.segments[0], typeof c.segments[0], typeof c.segments[0]];
    const first = await completeSegment(h, s0, 5);
    const second = await completeSegment(h, s1, 4);
    const third = await produce(h, s2.image.id, 'image');
    // A sibling: another image from the character, beside image 0, not downstream of video 0.
    const sibling = (await addNode(p.id, { type: 'image', x: 360, y: -300 })).body.node.id;
    await edge(p.id, c.character.id, sibling, 'subject');
    const siblingJob = await produce(h, sibling, 'image');

    await run(h, s0.video.id);
    const other = await runNext(h, 'video');
    const openVideo = await run(h, s2.video.id);
    const res = await dash(h, 'post', `/jobs/${other}/accept`);
    expect(res.status).toBe(200);
    expect(res.body.node).toMatchObject({ id: s0.video.id, output_job_id: other });
    expect(res.body.reset).toEqual([
      { node_id: s0.frame!.id, cleared: ['output', 'cut'], cancelled_job_ids: [] },
      { node_id: s1.image.id, cleared: ['output'], cancelled_job_ids: [] },
      { node_id: s1.video.id, cleared: ['output'], cancelled_job_ids: [] },
      { node_id: s1.frame!.id, cleared: ['output', 'cut'], cancelled_job_ids: [] },
      { node_id: s2.image.id, cleared: ['output'], cancelled_job_ids: [] },
      { node_id: s2.video.id, cleared: [], cancelled_job_ids: [openVideo.id] },
    ]);
    expect(await jobState(openVideo.id)).toBe('cancelled');
    const after = await detail(p.id);
    const out = (id: string) => after.nodes.find((n) => n.id === id)!;
    expect(out(s0.image.id).output_job_id).toBe(first.image);
    expect(out(sibling).output_job_id).toBe(siblingJob);
    expect(out(s0.frame!.id)).toMatchObject({ cut_seconds: null, output_job_id: null });
    // History stays.
    expect(after.jobs.map((j) => j.id)).toEqual(expect.arrayContaining([second.image, second.video, second.frame, third, first.frame]));

    // Choosing the same job again resets nothing.
    const again = await dash(h, 'post', `/jobs/${other}/accept`);
    expect(again.body.reset).toEqual([]);
  });

  it('a new join choice is the concat node\'s output; another video downstream of nothing resets only the join', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    await completeSegment(h, c.segments[0]!, 5);
    await completeSegment(h, c.segments[1]!);
    await dash(h, 'patch', `/nodes/${c.concat.id}`).send({ transition: 'cut' });
    const joined = await produce(h, c.concat.id, 'concat', { duration: 13 });
    expect((await nodeOf(p.id, c.concat.id)).output_job_id).toBe(joined);

    await run(h, c.segments[1]!.video.id);
    const other = await runNext(h, 'video');
    const res = await dash(h, 'post', `/jobs/${other}/accept`);
    expect(res.body.reset).toEqual([{ node_id: c.concat.id, cleared: ['output'], cancelled_job_ids: [] }]);
    // That join no longer matches the clips.
    expect((await dash(h, 'post', `/jobs/${joined}/accept`)).status).toBe(409);
  });
});

describe('cut', () => {
  it('sets a cut only inside the chosen source video and queues the frame job as the node output', async () => {
    const p = await createProject(h, { outfits: 1 });
    const s0 = chainOf(p).segments[0]!;
    const cut = (seconds: unknown) => dash(h, 'put', `/nodes/${s0.frame!.id}/cut`).send({ seconds });
    expect((await cut(2)).status).toBe(409); // no video chosen
    const { video } = await completeSegment(h, s0);
    expect((await cut(8)).status).toBe(400);
    expect((await cut(0)).status).toBe(400);
    expect((await cut('2')).status).toBe(400);

    const res = await cut(6.5);
    expect(res.status).toBe(200);
    expect(res.body.node).toMatchObject({ cut_seconds: 6.5, output_job_id: res.body.frame_job.id });
    expect(res.body.frame_job).toMatchObject({ kind: 'frame', provider: null, input: { inputs: [await outputKey(video)], seconds: 6.5 } });

    // The same cut again keeps the queued frame.
    const again = await cut(6.5);
    expect(again.body).toMatchObject({ frame_job: { id: res.body.frame_job.id }, reset: [] });
    // A new cut cancels the old frame and queues its own.
    const moved = await cut(3);
    expect(await jobState(res.body.frame_job.id)).toBe('cancelled');
    expect(moved.body.frame_job.input.seconds).toBe(3);
    // Only a frame node has a cut.
    expect((await dash(h, 'put', `/nodes/${s0.video.id}/cut`).send({ seconds: 2 })).status).toBe(400);
  });

  it('re-queues a failed frame on the same cut', async () => {
    const p = await createProject(h, { outfits: 1 });
    const s0 = chainOf(p).segments[0]!;
    await completeSegment(h, s0);
    const first = (await dash(h, 'put', `/nodes/${s0.frame!.id}/cut`).send({ seconds: 4 })).body.frame_job;
    const job = (await claim(h, ['frame']))!;
    await authed(h.http().post(`/internal/outfit-jobs/${job.id}/result`)).send({ claim: job.claim, error: 'ffmpeg' });
    const again = await dash(h, 'put', `/nodes/${s0.frame!.id}/cut`).send({ seconds: 4 });
    expect(again.body.frame_job.id).not.toBe(first.id);
    expect(again.body.node.output_job_id).toBe(again.body.frame_job.id);
  });

  it('refuses a cut on a video that has no duration', async () => {
    const p = await createProject(h, { outfits: 1 });
    const s0 = chainOf(p).segments[0]!;
    const { video } = await completeSegment(h, s0);
    await h.pool.query(`UPDATE outfit_jobs SET output_meta = '{}' WHERE id = $1`, [video]);
    expect((await dash(h, 'put', `/nodes/${s0.frame!.id}/cut`).send({ seconds: 2 })).status).toBe(409);
  });

  it('treats the same cut from a video player as unchanged (the column keeps every bit)', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const seconds = 2.7333333333333334;
    const { frame } = await completeSegment(h, c.segments[0]!, seconds);
    const next = await completeSegment(h, c.segments[1]!);
    const again = await dash(h, 'put', `/nodes/${c.segments[0]!.frame!.id}/cut`).send({ seconds });
    expect(again.body).toMatchObject({ reset: [], frame_job: { id: frame } });
    expect(await nodeOf(p.id, c.segments[1]!.video.id)).toMatchObject({ output_job_id: next.video });
  });

  it('a changed cut resets downstream; null removes the cut and the frame', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    await completeSegment(h, c.segments[0]!, 5);
    const pending = await run(h, c.segments[1]!.image.id);
    const moved = await dash(h, 'put', `/nodes/${c.segments[0]!.frame!.id}/cut`).send({ seconds: 2 });
    expect(moved.body.reset).toEqual([{ node_id: c.segments[1]!.image.id, cleared: [], cancelled_job_ids: [pending.id] }]);
    await runNext(h, 'frame');
    const image = await produce(h, c.segments[1]!.image.id, 'image');

    const cleared = await dash(h, 'put', `/nodes/${c.segments[0]!.frame!.id}/cut`).send({ seconds: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ node: { cut_seconds: null, output_job_id: null }, frame_job: null });
    expect(cleared.body.reset).toEqual([{ node_id: c.segments[1]!.image.id, cleared: ['output'], cancelled_job_ids: [] }]);
    expect(await jobState(image)).toBe('done');
    const twice = await dash(h, 'put', `/nodes/${c.segments[0]!.frame!.id}/cut`).send({ seconds: null });
    expect(twice.body.reset).toEqual([]);
  });
});

describe('rewiring', () => {
  it('a new edge resets the target and what follows it', async () => {
    const p = await createProject(h, { outfits: 1, background: true });
    const c = chainOf(p);
    const s1 = c.segments[1]!;
    await completeSegment(h, c.segments[0]!, 5);
    const image = await produce(h, s1.image.id, 'image');
    const res = await edge(p.id, c.background!.id, s1.image.id, 'background');
    expect(res.status).toBe(201);
    expect(res.body.reset).toEqual([{ node_id: s1.image.id, cleared: ['output'], cancelled_job_ids: [] }]);
    // Built without the background, so it no longer fits.
    expect((await dash(h, 'post', `/jobs/${image}/accept`)).status).toBe(409);
    expect((await run(h, s1.image.id)).input.inputs).toHaveLength(3);
  });

  it('a new or removed edge cancels the target\'s own open job', async () => {
    const p = await createProject(h, { outfits: 1, background: true });
    const c = chainOf(p);
    const s1 = c.segments[1]!;
    await completeSegment(h, c.segments[0]!, 5);
    const first = await run(h, s1.image.id);
    const added = await edge(p.id, c.background!.id, s1.image.id, 'background');
    expect(added.body.reset).toEqual([{ node_id: s1.image.id, cleared: [], cancelled_job_ids: [first.id] }]);
    const second = await run(h, s1.image.id);
    const removed = await dash(h, 'delete', `/edges/${added.body.edge.id}`);
    expect(removed.body.reset).toEqual([{ node_id: s1.image.id, cleared: [], cancelled_job_ids: [second.id] }]);
    expect([await jobState(first.id), await jobState(second.id)]).toEqual(['cancelled', 'cancelled']);
  });

  it('removing an edge resets the target and downstream, and leaves upstream alone', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const [s0, s1] = c.segments as [typeof c.segments[0], typeof c.segments[0]];
    const first = await completeSegment(h, s0, 5);
    const second = await completeSegment(h, s1);
    const res = await dash(h, 'delete', `/edges/${edgeId(p, c.outfits[0]!.id, s1.image.id)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      deleted: true,
      reset: [
        { node_id: s1.image.id, cleared: ['output'], cancelled_job_ids: [] },
        { node_id: s1.video.id, cleared: ['output'], cancelled_job_ids: [] },
      ],
    });
    expect(await nodeOf(p.id, s0.frame!.id)).toMatchObject({ output_job_id: first.frame, cut_seconds: 5 });
    expect(second.image).toBeTruthy();
    expect((await dash(h, 'delete', `/edges/${edgeId(p, c.outfits[0]!.id, s1.image.id)}`)).status).toBe(404);
  });

  it('removing a clip closes ranks', async () => {
    const p = await createProject(h, { outfits: 2 });
    const c = chainOf(p);
    const [f0, f1] = [c.segments[0]!.frame!.id, c.segments[1]!.frame!.id];
    const v2 = c.segments[2]!.video.id;
    const res = await dash(h, 'delete', `/edges/${edgeId(p, f1, c.concat.id)}`);
    expect(res.body.reset).toEqual([]);
    const clips = (await detail(p.id)).edges.filter((e) => e.target_id === c.concat.id).sort((a, b) => a.position - b.position);
    expect(clips.map((e) => [e.source_id, e.position])).toEqual([[f0, 0], [v2, 1]]);
    // A new clip goes after them.
    expect((await edge(p.id, f1, c.concat.id, 'clip')).body.edge.position).toBe(2);
  });

  it('reordering clips resets only the join', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    await completeSegment(h, c.segments[0]!, 5);
    await completeSegment(h, c.segments[1]!);
    await dash(h, 'patch', `/nodes/${c.concat.id}`).send({ transition: 'cut' });
    const join = await produce(h, c.concat.id, 'concat', { duration: 13 });
    const pending = await run(h, c.concat.id);
    const order = p.edges.filter((e) => e.target_id === c.concat.id).sort((a, b) => a.position - b.position).map((e) => e.id);
    const before = (await detail(p.id)).nodes;

    const same = await dash(h, 'put', `/nodes/${c.concat.id}/clips`).send({ edge_ids: order });
    expect(same.body.reset).toEqual([]);
    const flipped = await dash(h, 'put', `/nodes/${c.concat.id}/clips`).send({ edge_ids: [...order].reverse() });
    expect(flipped.status).toBe(200);
    expect(flipped.body.edges.map((e: { id: string; position: number }) => [e.id, e.position])).toEqual([[order[1], 0], [order[0], 1]]);
    expect(flipped.body.reset).toEqual([{ node_id: c.concat.id, cleared: ['output'], cancelled_job_ids: [pending.id] }]);
    const after = (await detail(p.id)).nodes;
    expect(after.filter((n) => n.id !== c.concat.id).map((n) => [n.id, n.output_job_id, n.cut_seconds])).toEqual(
      before.filter((n) => n.id !== c.concat.id).map((n) => [n.id, n.output_job_id, n.cut_seconds]),
    );
    expect((await dash(h, 'post', `/jobs/${join}/accept`)).status).toBe(409);
    // The flipped join runs with the clips in the new order.
    const flippedJob = await run(h, c.concat.id);
    expect((flippedJob.input.clips as Array<{ cut_seconds: number | null }>).map((x) => x.cut_seconds)).toEqual([null, 5]);
  });

  it('validates a clip order', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const ids = p.edges.filter((e) => e.target_id === c.concat.id).map((e) => e.id);
    const put = (id: string, edge_ids: string[]) => dash(h, 'put', `/nodes/${id}/clips`).send({ edge_ids });
    expect((await put(c.concat.id, [ids[0]!])).status).toBe(400);
    expect((await put(c.concat.id, [ids[0]!, ids[0]!])).status).toBe(400);
    expect((await put(c.concat.id, [ids[0]!, p.edges.find((e) => e.slot === 'subject')!.id])).status).toBe(400);
    expect((await put(c.segments[0]!.image.id, ids)).status).toBe(400);
  });
});

describe('delete node', () => {
  it('is refused while the node has an open job', async () => {
    const p = await createProject(h, { outfits: 1 });
    const s0 = chainOf(p).segments[0]!;
    const job = await run(h, s0.image.id);
    const res = await dash(h, 'delete', `/nodes/${s0.image.id}`);
    expect(res.status).toBe(409);
    await dash(h, 'post', `/jobs/${job.id}/cancel`);
    expect((await dash(h, 'delete', `/nodes/${s0.image.id}`)).status).toBe(200);
  });

  it('removes the node, its edges, its jobs and their files, and resets what it fed', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const [s0, s1] = c.segments as [typeof c.segments[0], typeof c.segments[0]];
    const first = await completeSegment(h, s0, 5);
    const second = await produce(h, s1.image.id, 'image');
    const frameFile = await outputKey(first.frame!);
    const res = await dash(h, 'delete', `/nodes/${s0.frame!.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      deleted: true,
      files: 1,
      reset: [{ node_id: s1.image.id, cleared: ['output'], cancelled_job_ids: [] }],
    });
    await expect(readFile(join(h.dataDir, frameFile))).rejects.toMatchObject({ code: 'ENOENT' });
    const after = await detail(p.id);
    expect(after.nodes.some((n) => n.id === s0.frame!.id)).toBe(false);
    expect(after.edges.some((e) => e.source_id === s0.frame!.id || e.target_id === s0.frame!.id)).toBe(false);
    expect(after.jobs.some((j) => j.id === first.frame)).toBe(false);
    expect(after.jobs.some((j) => j.id === second)).toBe(true);
    // The join's remaining clip closes ranks.
    expect(after.edges.filter((e) => e.target_id === c.concat.id).map((e) => e.position)).toEqual([0]);
    expect((await dash(h, 'delete', `/nodes/${s0.frame!.id}`)).status).toBe(404);
  });

  it('cancels the open jobs of the nodes it fed and further downstream', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const [s0, s1] = c.segments as [typeof c.segments[0], typeof c.segments[0]];
    await completeSegment(h, s0, 5);
    await produce(h, s1.image.id, 'image');
    const video = await run(h, s1.video.id);
    const res = await dash(h, 'delete', `/nodes/${s0.frame!.id}`);
    expect(res.body.reset).toEqual([
      { node_id: s1.image.id, cleared: ['output'], cancelled_job_ids: [] },
      { node_id: s1.video.id, cleared: [], cancelled_job_ids: [video.id] },
    ]);
    expect(await jobState(video.id)).toBe('cancelled');
  });

  it('deletes an input node with its uploaded image', async () => {
    const p = await createProject(h, { outfits: 1 });
    const c = chainOf(p);
    const key = await uploadKeyOf(c.outfits[0]!.id);
    expect((await dash(h, 'delete', `/nodes/${c.outfits[0]!.id}`)).body).toMatchObject({ deleted: true, files: 1, reset: [] });
    await expect(readFile(join(h.dataDir, key))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('cancel', () => {
  it('cancels a pending job and refuses a finished one; the node is free again', async () => {
    const p = await createProject(h);
    const image = chainOf(p).segments[0]!.image.id;
    const job = await run(h, image);
    const res = await dash(h, 'post', `/jobs/${job.id}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'cancelled', node_id: image });
    expect(await claim(h)).toBeNull();
    expect((await dash(h, 'post', `/jobs/${job.id}/cancel`)).status).toBe(409);
    await run(h, image);
  });
});

describe('media links', () => {
  const links = (items: unknown[]) => authed(h.http().post('/api/dashboard/media-links/outfit')).send({ items });

  it('signs job outputs and input node uploads on local disk, and the signed URL serves the file', async () => {
    const p = await createProject(h, { background: true });
    const c = chainOf(p);
    const pending = await run(h, c.segments[0]!.image.id);
    let res = await links([{ kind: 'outfit_job', id: pending.id }]);
    expect(res.status).toBe(200);
    expect(res.body.links).toEqual([{ kind: 'outfit_job', id: pending.id, available: false }]);

    await runNext(h, 'image');
    res = await links([
      { kind: 'outfit_job', id: pending.id },
      { kind: 'outfit_upload', id: c.character.id },
      { kind: 'outfit_upload', id: c.background!.id },
      { kind: 'outfit_upload', id: c.outfits[1]!.id },
      // Not an input node, not a node, a job as an upload: nothing.
      { kind: 'outfit_upload', id: c.segments[0]!.image.id },
      { kind: 'outfit_upload', id: p.id },
      { kind: 'outfit_upload', id: pending.id },
      { kind: 'outfit_job', id: c.character.id },
    ]);
    expect(res.body.links.map((l: { available: boolean }) => l.available)).toEqual([true, true, true, true, false, false, false, false]);

    const [output, character, , outfit] = res.body.links;
    const got = await h.http().get(output.url).buffer(true);
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('image/jpeg');
    expect(got.body).toEqual(JPEG);
    expect((await h.http().get(character.url)).headers['content-type']).toBe('image/jpeg');
    const webp = await h.http().get(outfit.url).buffer(true);
    expect(webp.headers['content-type']).toBe('image/webp');
    expect(webp.body).toEqual(WEBP);

    const range = await h.http().get(output.url).set('Range', 'bytes=0-3').buffer(true);
    expect(range.status).toBe(206);
    expect(range.body).toEqual(JPEG.subarray(0, 4));
  });

  it('serves a video output as mp4, and stops serving once the project is deleted', async () => {
    const p = await createProject(h);
    const { video } = await completeSegment(h, chainOf(p).segments[0]!);
    const res = await links([{ kind: 'outfit_job', id: video }]);
    const got = await h.http().get(res.body.links[0].url).buffer(true);
    expect(got.headers['content-type']).toBe('video/mp4');
    expect(got.body).toEqual(MP4);
    await dash(h, 'delete', `/projects/${p.id}`);
    expect((await h.http().get(res.body.links[0].url)).status).toBe(404);
  });

  it('never serves a key outside the row\'s own project or of another shape, whatever the row says', async () => {
    const p = await createProject(h);
    const other = await createProject(h);
    const c = chainOf(p);
    await run(h, c.segments[0]!.image.id);
    const job = await runNext(h, 'image');
    const foreign = await uploadKeyOf(chainOf(other).character.id);
    const planted = [foreign, `outfit/${p.id}/uploads/../../secret.jpg`, `outfit/${p.id}/x.jpg`, `outfit/${p.id}/uploads/character.jpg`];
    for (const key of planted) {
      await h.pool.query('UPDATE outfit_jobs SET output_key = $2 WHERE id = $1', [job, key]);
      expect((await links([{ kind: 'outfit_job', id: job }])).body.links[0].available).toBe(false);
      await h.pool.query('UPDATE outfit_nodes SET upload_key = $2 WHERE id = $1', [c.character.id, key]);
      expect((await links([{ kind: 'outfit_upload', id: c.character.id }])).body.links[0].available).toBe(false);
    }
  });

  it('takes an id in upper case and signs a link that opens', async () => {
    const p = await createProject(h);
    const id = chainOf(p).character.id;
    const res = await links([{ kind: 'outfit_upload', id: id.toUpperCase() }]);
    expect(res.body.links[0]).toMatchObject({ id, available: true });
    expect((await h.http().get(res.body.links[0].url)).status).toBe(200);
  });

  it('validates the request', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect((await links([{ kind: 'outfit_job', id: '1234' }])).status).toBe(400);
    expect((await links([{ kind: 'thumb', id }])).status).toBe(400);
    // The role of the item-based links is gone.
    expect((await links([{ kind: 'outfit_upload', id, role: 'character' }])).status).toBe(400);
    expect((await links([])).status).toBe(400);
  });

  it('posts a result through the worker helper', async () => {
    // Guards the helper the other tests rely on: a wrong file type is refused, not stored.
    const p = await createProject(h);
    await run(h, chainOf(p).segments[0]!.image.id);
    const job = await claim(h, ['image']);
    expect((await postResult(h, job!, { file: MP4 })).status).toBe(400);
  });
});
