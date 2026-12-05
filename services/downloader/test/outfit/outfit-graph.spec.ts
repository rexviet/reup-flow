/**
 * The pure graph rules and the default prompts: the slot table, cycles, the reset order, input
 * resolution and the seeded chain. The routes that use them are covered in outfit.e2e-spec.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  defaultPromptFor,
  defaultPromptName,
  FIRST_FRAME_PREFIX,
  PROMPT_DEFAULTS,
  SWAP_STANCE,
} from '../../src/outfit/default-prompts';
import { OutfitGraph, SEED_COLUMN, SEED_ROW, seedGraph, type GraphEdge, type GraphJob, type GraphNode } from '../../src/outfit/outfit-graph';

const node = (id: string, type: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id,
  type,
  x: 0,
  y: 0,
  uploadKey: ['character', 'outfit', 'background'].includes(type) ? `up/${id}` : null,
  prompt: null,
  cutSeconds: null,
  transition: null,
  outputJobId: null,
  ...extra,
});
let edgeSeq = 0;
const edge = (sourceId: string, targetId: string, slot: string, position = 0): GraphEdge => ({
  id: `e${++edgeSeq}`,
  sourceId,
  targetId,
  slot,
  position,
});
const done = (id: string, nodeId: string, extra: Partial<GraphJob> = {}): GraphJob => ({
  id,
  nodeId,
  state: 'done',
  outputKey: `out/${id}`,
  outputMeta: { duration: 8 },
  ...extra,
});

describe('default prompts', () => {
  const dir = resolve(__dirname, '../../../..');

  it('prefixes every dance with the first paragraph of dance-strong.txt, verbatim', () => {
    const strong = readFileSync(resolve(dir, 'output/outfit-strong-prompt-261203/dance-strong.txt'), 'utf8');
    expect(FIRST_FRAME_PREFIX).toBe(strong.split('\n\n')[0]);
    for (const dance of [PROMPT_DEFAULTS.dance, PROMPT_DEFAULTS.dance_bg]) {
      expect(dance.startsWith(`${FIRST_FRAME_PREFIX}\n\nA young woman performs`)).toBe(true);
    }
    // The studio dance after the prefix is the body of dance-strong.txt.
    expect(PROMPT_DEFAULTS.dance).toBe(strong.trimEnd());
    expect(PROMPT_DEFAULTS.dance_bg).toContain('in the place shown in the starting frame');
    expect(PROMPT_DEFAULTS.dance_bg).not.toContain('light-gray');
  });

  it('ends both swaps with the stance sentences and keeps the old wording before them', () => {
    expect(SWAP_STANCE).toMatch(/^Keep her exact leg and feet stance from the first image: .* as in the first image\.$/);
    expect(PROMPT_DEFAULTS.swap).toMatch(/^Edit the first image: \[Image #1\] change only her outfit .* first image\. Keep her exact leg/);
    expect(PROMPT_DEFAULTS.swap.endsWith(` ${SWAP_STANCE}`)).toBe(true);
    expect(PROMPT_DEFAULTS.swap_bg.endsWith(` ${SWAP_STANCE}`)).toBe(true);
    expect(PROMPT_DEFAULTS.swap).toContain('plain light-gray studio background');
    expect(PROMPT_DEFAULTS.swap_bg).not.toContain('light-gray');
  });

  it('has START_ORIGINAL for the character alone and START_ORIGINAL_BG with the background as image 2', () => {
    expect(PROMPT_DEFAULTS.start_original).toMatch(/^Take the woman from the image \[Image #1\] exactly as she is, in her own outfit/);
    expect(PROMPT_DEFAULTS.start_original).not.toContain('[Image #2]');
    expect(PROMPT_DEFAULTS.start_original_bg).toContain('in the place shown in the second image [Image #2]');
    expect(PROMPT_DEFAULTS.start).toContain('wearing the outfit from the second image [Image #2]');
    expect(PROMPT_DEFAULTS.start_bg).toContain('third image [Image #3]');
    expect(Object.keys(PROMPT_DEFAULTS).sort()).toEqual(
      ['dance', 'dance_bg', 'start', 'start_bg', 'start_original', 'start_original_bg', 'swap', 'swap_bg'],
    );
  });

  it.each([
    ['image', 'character', false, false, false, 'start_original'],
    ['image', 'character', false, true, true, 'start_original_bg'],
    ['image', 'character', true, false, false, 'start'],
    ['image', 'character', true, true, true, 'start_bg'],
    // A background edge is what makes a START use the background, not the project's node.
    ['image', 'character', false, false, true, 'start_original'],
    ['image', 'frame', true, false, false, 'swap'],
    ['image', 'image', true, false, true, 'swap_bg'],
    ['image', null, false, false, true, 'swap_bg'],
    ['video', null, false, false, false, 'dance'],
    ['video', null, false, false, true, 'dance_bg'],
  ] as const)('%s with a %s subject (outfit %s, background edge %s, project background %s) gets %s', (type, subject, outfit, bgEdge, projectBg, name) => {
    expect(defaultPromptName(type, subject, outfit, bgEdge, projectBg)).toBe(name);
    expect(defaultPromptFor(type, subject, outfit, bgEdge, projectBg)).toBe(PROMPT_DEFAULTS[name]);
  });
});

describe('edge rules', () => {
  const graph = new OutfitGraph(
    [
      node('c', 'character'),
      node('o', 'outfit'),
      node('b', 'background'),
      node('i1', 'image'),
      node('i2', 'image'),
      node('v1', 'video'),
      node('f1', 'frame'),
      node('j', 'concat'),
    ],
    [edge('c', 'i1', 'subject'), edge('i1', 'v1', 'image'), edge('v1', 'f1', 'video'), edge('f1', 'i2', 'subject'), edge('f1', 'j', 'clip')],
    [],
  );
  const refusal = (s: string, t: string, slot: Parameters<typeof graph.edgeRefusal>[2]) => graph.edgeRefusal(s, t, slot);

  it('accepts every source type the slot table names', () => {
    expect(refusal('o', 'i1', 'outfit')).toBeNull();
    expect(refusal('b', 'i1', 'background')).toBeNull();
    expect(refusal('v1', 'j', 'clip')).toBeNull();
  });

  it.each([
    ['o', 'v1', 'image', 400], // an outfit cannot feed a video
    ['v1', 'i2', 'outfit', 400], // a video is not an outfit
    ['c', 'v1', 'subject', 400], // a video node has no subject slot
    ['i1', 'c', 'subject', 400], // an input node has no slots
    ['i1', 'i1', 'subject', 400], // self
    ['x', 'i1', 'outfit', 400], // not in the project
    ['o', 'x', 'outfit', 400],
    ['c', 'i2', 'subject', 409], // the single subject slot is taken
    ['f1', 'j', 'clip', 409], // the same clip twice
  ] as const)('refuses %s -> %s.%s with %s', (s, t, slot, status) => {
    expect(refusal(s, t, slot)?.status).toBe(status);
  });

  it('takes at most 100 clips, the inputs a worker can read', () => {
    const videos = Array.from({ length: 101 }, (_, i) => node(`v${i}`, 'video'));
    const clips = videos.slice(0, 100).map((v, i) => edge(v.id, 'j', 'clip', i));
    const g = new OutfitGraph([...videos, node('j', 'concat')], clips, []);
    expect(g.edgeRefusal('v100', 'j', 'clip')?.status).toBe(409);
    const room = new OutfitGraph([...videos, node('j', 'concat')], clips.slice(1), []);
    expect(room.edgeRefusal('v100', 'j', 'clip')).toBeNull();
  });

  it('refuses an edge that closes a cycle', () => {
    // a -> v -> f -> b: b back into a's free subject slot would loop, three nodes away.
    const g = new OutfitGraph(
      [node('a', 'image'), node('v', 'video'), node('f', 'frame'), node('b', 'image'), node('free', 'image')],
      [edge('a', 'v', 'image'), edge('v', 'f', 'video'), edge('f', 'b', 'subject')],
      [],
    );
    expect(g.edgeRefusal('b', 'a', 'subject')).toMatchObject({ status: 409, message: expect.stringContaining('vòng lặp') });
    expect(g.edgeRefusal('b', 'free', 'subject')).toBeNull();
  });
});

describe('downstream and order', () => {
  it('lists descendants upstream first, ties by canvas position', () => {
    const g = new OutfitGraph(
      [node('a', 'image'), node('r', 'video', { x: 10, y: 5 }), node('l', 'video', { x: 10, y: 1 }), node('j', 'concat', { x: 50 })],
      [edge('a', 'r', 'image'), edge('a', 'l', 'image'), edge('r', 'j', 'clip', 0), edge('l', 'j', 'clip', 1)],
      [],
    );
    const down = g.descendants(['a']);
    expect([...down].sort()).toEqual(['j', 'l', 'r']);
    expect(g.ordered(new Set(['j', 'r', 'l', 'a']))).toEqual(['a', 'l', 'r', 'j']);
  });
});

describe('inputs of a node', () => {
  const nodes = [
    node('c', 'character'),
    node('o', 'outfit'),
    node('b', 'background'),
    node('i', 'image', { outputJobId: 'ji' }),
    node('v', 'video', { outputJobId: 'jv' }),
    node('f', 'frame', { outputJobId: 'jf', cutSeconds: 5 }),
    node('i2', 'image', { outputJobId: 'ji2' }),
    node('v2', 'video', { outputJobId: 'jv2' }),
    node('j', 'concat'),
  ];
  const edges = [
    edge('c', 'i', 'subject'),
    edge('b', 'i', 'background'),
    edge('i', 'v', 'image'),
    edge('v', 'f', 'video'),
    edge('f', 'i2', 'subject'),
    edge('o', 'i2', 'outfit'),
    edge('i2', 'v2', 'image'),
    edge('v2', 'j', 'clip', 1),
    edge('f', 'j', 'clip', 0),
  ];
  const jobs = [done('ji', 'i'), done('jv', 'v'), done('jf', 'f'), done('ji2', 'i2'), done('jv2', 'v2')];
  const g = new OutfitGraph(nodes, edges, jobs);

  it('orders image inputs subject, outfit, background', () => {
    expect(g.fileInputs(g.node('i')!)).toEqual({ ok: true, value: ['up/c', 'up/b'] });
    expect(g.fileInputs(g.node('i2')!)).toEqual({ ok: true, value: ['out/jf', 'up/o'] });
    expect(g.fileInputs(g.node('v')!)).toEqual({ ok: true, value: ['out/ji'] });
  });

  it('builds clips in edge order: a frame clip is its video cut, a video clip is whole', () => {
    expect(g.clips(g.node('j')!)).toEqual({
      ok: true,
      value: [
        { video_key: 'out/jv', cut_seconds: 5 },
        { video_key: 'out/jv2', cut_seconds: null },
      ],
    });
  });

  it('has no output for a chosen job that is not done, or that belongs to another node', () => {
    const pending = new OutfitGraph(nodes, edges, [...jobs.filter((j) => j.id !== 'jf'), done('jf', 'f', { state: 'pending', outputKey: null })]);
    expect(pending.fileInputs(pending.node('i2')!)).toMatchObject({ ok: false, reason: expect.stringContaining('Cắt frame') });
    const foreign = new OutfitGraph(nodes, edges, [...jobs.filter((j) => j.id !== 'ji'), done('ji', 'other')]);
    expect(foreign.fileInputs(foreign.node('v')!).ok).toBe(false);
  });

  it('needs a subject and two clips', () => {
    const bare = new OutfitGraph([node('i', 'image'), node('j', 'concat'), node('v', 'video', { outputJobId: 'jv' })], [edge('v', 'j', 'clip')], [done('jv', 'v')]);
    expect(bare.fileInputs(bare.node('i')!).ok).toBe(false);
    expect(bare.clips(bare.node('j')!)).toMatchObject({ ok: false, reason: expect.stringContaining('2 clip') });
  });
});

describe('seeded chain', () => {
  let n = 0;
  const newId = () => `n${++n}`;
  const up = (id: string) => ({ id, key: `k/${id}` });

  it('starts from the original outfit, then one swap per outfit, and joins frames 0..N-1 and video N', () => {
    const { nodes, edges } = seedGraph({ newId, character: up('c'), outfits: [up('o1'), up('o2')], background: null });
    expect(nodes.map((x) => x.type)).toEqual([
      'character', 'outfit', 'outfit',
      'image', 'video', 'frame',
      'image', 'video', 'frame',
      'image', 'video',
      'concat',
    ]);
    const g = new OutfitGraph(nodes.map((x) => node(x.id, x.type, x)), edges.map((e) => edge(e.sourceId, e.targetId, e.slot, e.position)), []);
    const images = nodes.filter((x) => x.type === 'image');
    expect(images.map((i) => i.prompt)).toEqual([PROMPT_DEFAULTS.start_original, PROMPT_DEFAULTS.swap, PROMPT_DEFAULTS.swap]);
    expect(nodes.filter((x) => x.type === 'video').every((v) => v.prompt === PROMPT_DEFAULTS.dance)).toBe(true);
    expect(g.inputs(images[0]!.id, 'subject')[0]!.sourceId).toBe('c');
    expect(g.inputs(images[1]!.id, 'outfit')[0]!.sourceId).toBe('o1');
    expect(g.inputs(images[2]!.id, 'outfit')[0]!.sourceId).toBe('o2');
    const frames = nodes.filter((x) => x.type === 'frame').map((x) => x.id);
    expect(g.inputs(images[1]!.id, 'subject')[0]!.sourceId).toBe(frames[0]);
    expect(g.inputs(images[2]!.id, 'subject')[0]!.sourceId).toBe(frames[1]);
    const concat = nodes.find((x) => x.type === 'concat')!.id;
    const lastVideo = nodes.filter((x) => x.type === 'video')[2]!.id;
    expect(g.inputs(concat, 'clip').map((e) => [e.sourceId, e.position])).toEqual([
      [frames[0], 0],
      [frames[1], 1],
      [lastVideo, 2],
    ]);
    // Every seeded edge passes the rules it would meet when drawn by hand.
    for (const e of edges) {
      const without = new OutfitGraph([...g.nodes.values()], g.edges.filter((x) => !(x.sourceId === e.sourceId && x.targetId === e.targetId)), []);
      expect(without.edgeRefusal(e.sourceId, e.targetId, e.slot)).toBeNull();
    }
  });

  it('wires the background into the first image only, with the _bg prompts', () => {
    const { nodes, edges } = seedGraph({ newId, character: up('c'), outfits: [up('o1')], background: up('b') });
    const images = nodes.filter((x) => x.type === 'image');
    expect(images.map((i) => i.prompt)).toEqual([PROMPT_DEFAULTS.start_original_bg, PROMPT_DEFAULTS.swap_bg]);
    expect(nodes.filter((x) => x.type === 'video').every((v) => v.prompt === PROMPT_DEFAULTS.dance_bg)).toBe(true);
    expect(edges.filter((e) => e.slot === 'background')).toEqual([{ sourceId: 'b', targetId: images[0]!.id, slot: 'background', position: 0 }]);
    expect(nodes.find((x) => x.id === 'b')).toMatchObject({ type: 'background', uploadKey: 'k/b', x: 0 });
  });

  it('lays the chain out by step: a column per segment, each outfit just left of and above the image it feeds, the join at the far right', () => {
    for (const background of [null, up('b')]) {
      const { nodes, edges } = seedGraph({ newId, character: up('c'), outfits: [up('o1'), up('o2'), up('o3')], background });
      const at = new Map(nodes.map((x) => [x.id, x]));
      const ofType = (t: string) => nodes.filter((x) => x.type === t);
      const [images, videos, frames] = [ofType('image'), ofType('video'), ofType('frame')];

      // The character is the leftmost node, at the height of the first image.
      const character = at.get('c')!;
      expect(character.x).toBe(0);
      expect(nodes.every((x) => x.x >= 0)).toBe(true);
      expect(character.y).toBe(images[0]!.y);

      // Segment k: image on top, video in the middle, frame at the bottom, one column each, left to right.
      images.forEach((image, k) => {
        const column = [image, videos[k]!, frames[k]].filter((x) => x !== undefined);
        expect(new Set(column.map((x) => x.x)).size).toBe(1);
        expect(column.map((x) => x.y)).toEqual([...column.map((x) => x.y)].sort((a, b) => a - b));
        expect(new Set(column.map((x) => x.y)).size).toBe(column.length);
        if (k > 0) expect(image.x - images[k - 1]!.x).toBe(SEED_COLUMN);
      });

      // Each outfit sits one column left of the image it feeds and above it.
      for (const e of edges.filter((x) => x.slot === 'outfit')) {
        const outfit = at.get(e.sourceId)!;
        const image = at.get(e.targetId)!;
        expect(image.x - outfit.x).toBe(SEED_COLUMN);
        expect(outfit.y).toBeLessThan(image.y);
      }

      // The join is right of everything else.
      const concat = ofType('concat')[0]!;
      expect(nodes.filter((x) => x !== concat).every((x) => x.x < concat.x)).toBe(true);

      // No wire runs right to left, and a wire between columns spans one column (the join's clips aside).
      for (const e of edges) {
        const [s, t] = [at.get(e.sourceId)!, at.get(e.targetId)!];
        expect(t.x).toBeGreaterThanOrEqual(s.x);
        if (e.slot !== 'clip') expect(t.x - s.x).toBeLessThanOrEqual(SEED_COLUMN);
      }

      // No two nodes share a grid cell, so no two cards overlap.
      for (const [i, a] of nodes.entries()) {
        for (const b of nodes.slice(i + 1)) {
          expect(Math.abs(a.x - b.x) >= SEED_COLUMN || Math.abs(a.y - b.y) >= SEED_ROW).toBe(true);
        }
      }
    }
  });
});
