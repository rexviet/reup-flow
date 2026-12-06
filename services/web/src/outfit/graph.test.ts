import { describe, expect, it } from 'vitest';
import type { OutfitProject } from '../api/types';
import { FakeOutfitServer } from './fake-outfit-server';
import {
  canConnect,
  defaultPromptName,
  describeReset,
  isStaleVariant,
  keyRef,
  missingInputs,
  modeOf,
  nodeById,
  nodeNames,
  previewLines,
  previewReset,
  stepNumbers,
} from './graph';

/** A seeded project (character, N outfits, optional background) and handles on its nodes. */
function seeded(outfits = 2, background = false) {
  const server = new FakeOutfitServer();
  server.seed('Test', outfits, background);
  const n = server.nodeOf.bind(server);
  return { server, n, view: (): OutfitProject => server.view() };
}

describe('canConnect', () => {
  it('allows the wires the slot table allows', () => {
    const { server, n, view } = seeded();
    server.deleteEdgeFor(n('image', 2), 'subject');
    expect(canConnect(view(), n('frame', 1).id, n('image', 2).id, 'subject')).toBeNull();
    expect(canConnect(view(), n('image', 1).id, n('image', 2).id, 'subject')).toBeNull();
    expect(canConnect(view(), n('video', 1).id, n('concat').id, 'clip')).toBeNull();
  });

  it('refuses a wrong source type, a missing slot, an input node as target and a node into itself', () => {
    const { server, n, view } = seeded();
    server.deleteEdgeFor(n('image', 2), 'subject');
    const p = view();
    expect(canConnect(p, n('video', 1).id, n('image', 2).id, 'subject')).toMatch(/không nhận Gen video/);
    expect(canConnect(p, n('outfit', 1).id, n('image', 2).id, 'subject')).toMatch(/không nhận Ảnh outfit/);
    expect(canConnect(p, n('character').id, n('video', 1).id, 'image')).toMatch(/không nhận Ảnh nhân vật/);
    expect(canConnect(p, n('image', 1).id, n('frame', 1).id, 'video')).toMatch(/không nhận Gen ảnh/);
    expect(canConnect(p, n('image', 1).id, n('concat').id, 'clip')).toMatch(/không nhận Gen ảnh/);
    expect(canConnect(p, n('character').id, n('image', 2).id, 'video')).toMatch(/không có ô này/);
    expect(canConnect(p, n('image', 1).id, n('character').id, 'subject')).toMatch(/không có ô này/);
    expect(canConnect(p, n('image', 2).id, n('image', 2).id, 'subject')).toMatch(/chính nó/);
    expect(canConnect(p, n('image', 1).id, n('image', 2).id, null)).toMatch(/không có ô này/);
  });

  it('refuses a second wire on a single slot, the same wire twice, and a cycle', () => {
    const { server, n, view } = seeded();
    // Subject of image 2 is taken by frame 1.
    expect(canConnect(view(), n('image', 1).id, n('image', 2).id, 'subject')).toMatch(/đã có dây nối/);
    expect(canConnect(view(), n('frame', 1).id, n('concat').id, 'clip')).toMatch(/đã được nối/);
    // Image 3 is downstream of image 1: feeding it back into image 1 closes a loop.
    server.deleteEdgeFor(n('image', 1), 'subject');
    expect(canConnect(view(), n('image', 3).id, n('image', 1).id, 'subject')).toMatch(/vòng lặp/);
    expect(canConnect(view(), n('frame', 2).id, n('image', 1).id, 'subject')).toMatch(/vòng lặp/);
  });
});

describe('modes and default prompts', () => {
  it('names START from the character and SWAP from a frame, and picks the default for the wiring', () => {
    const { server, n, view } = seeded(1);
    let p = view();
    expect(modeOf(p, nodeById(p, n('image', 1).id)!)).toBe('START');
    expect(modeOf(p, nodeById(p, n('image', 2).id)!)).toBe('SWAP');
    expect(modeOf(p, nodeById(p, n('video', 1).id)!)).toBeNull();
    expect(defaultPromptName(p, nodeById(p, n('image', 1).id)!)).toBe('start_original');
    expect(defaultPromptName(p, nodeById(p, n('image', 2).id)!)).toBe('swap');
    expect(defaultPromptName(p, nodeById(p, n('video', 2).id)!)).toBe('dance');
    expect(defaultPromptName(p, nodeById(p, n('frame', 1).id)!)).toBeNull();

    // An outfit wired into the start image makes it START (outfit given).
    server.connect(n('outfit', 1), n('image', 1), 'outfit');
    p = view();
    expect(defaultPromptName(p, nodeById(p, n('image', 1).id)!)).toBe('start');

    server.deleteEdgeFor(n('image', 2), 'subject');
    p = view();
    expect(modeOf(p, nodeById(p, n('image', 2).id)!)).toBeNull();
  });

  it('uses the background variants when the project has a background', () => {
    const { server, n, view } = seeded(1, true);
    let p = view();
    expect(defaultPromptName(p, nodeById(p, n('image', 1).id)!)).toBe('start_original_bg');
    expect(defaultPromptName(p, nodeById(p, n('image', 2).id)!)).toBe('swap_bg');
    expect(defaultPromptName(p, nodeById(p, n('video', 1).id)!)).toBe('dance_bg');
    server.connect(n('outfit', 1), n('image', 1), 'outfit');
    p = view();
    expect(defaultPromptName(p, nodeById(p, n('image', 1).id)!)).toBe('start_bg');
    // Without the background wire on the start image, the plain START.
    server.deleteEdgeFor(n('image', 1), 'background');
    p = view();
    expect(defaultPromptName(p, nodeById(p, n('image', 1).id)!)).toBe('start');
  });
});

describe('missingInputs', () => {
  it('says why each node cannot run yet, and nothing once it can', () => {
    const { server, n, view } = seeded(1);
    const reason = (type: Parameters<typeof n>[0], i = 1) => {
      const p = view();
      return missingInputs(p, nodeById(p, n(type, i).id)!);
    };
    expect(reason('image', 1)).toBeNull();
    expect(reason('video', 1)).toBe('Node Gen ảnh nguồn chưa có kết quả được chọn.');
    expect(reason('image', 2)).toBe('Node Cắt frame nguồn chưa có frame ở điểm cắt.');
    expect(reason('concat')).toMatch(/^Clip 1: /);
    expect(reason('frame', 1)).toMatch(/không chạy được/);

    const open = server.run(n('image', 1).id);
    expect(reason('image', 1)).toBe('Node này đang có một job chờ hoặc đang chạy.');
    server.finish(open.id);
    server.accept(open.id);
    expect(reason('video', 1)).toBeNull();

    server.complete(n('video', 1));
    server.cutAndFinish(n('frame', 1));
    server.complete(n('image', 2));
    server.complete(n('video', 2));
    expect(reason('concat')).toBe('Chọn kiểu chuyển cảnh trước khi ghép.');
    n('concat').transition = 'flash';
    expect(reason('concat')).toBeNull();

    n('video', 2).prompt = '   ';
    expect(reason('video', 2)).toBe('Node này chưa có prompt.');
    server.deleteEdgeFor(n('video', 2), 'image');
    n('video', 2).prompt = 'DANCE';
    expect(reason('video', 2)).toBe('Chưa nối ô "Ảnh".');
  });
});

describe('isStaleVariant', () => {
  it('marks a video built from an image that is no longer chosen, and a join whose cut moved', () => {
    const { server, n, view } = seeded(1);
    const firstImage = server.complete(n('image', 1));
    const video = server.complete(n('video', 1));
    let p = view();
    const job = (id: string) => p.jobs.find((j) => j.id === id)!;
    expect(isStaleVariant(p, nodeById(p, n('video', 1).id)!, job(video.id))).toBe(false);
    expect(isStaleVariant(p, nodeById(p, n('image', 1).id)!, job(firstImage.id))).toBe(false);

    // Another image variant chosen: the video was made from the old one.
    server.complete(n('image', 1));
    p = view();
    expect(isStaleVariant(p, nodeById(p, n('video', 1).id)!, job(video.id))).toBe(true);

    const video2 = server.complete(n('video', 1));
    server.cutAndFinish(n('frame', 1), 6);
    server.complete(n('image', 2));
    server.complete(n('video', 2));
    n('concat').transition = 'cut';
    const join = server.finish(server.run(n('concat').id).id);
    p = view();
    expect(isStaleVariant(p, nodeById(p, n('concat').id)!, job(join.id))).toBe(false);
    server.cutAndFinish(n('frame', 1), 5);
    p = view();
    expect(isStaleVariant(p, nodeById(p, n('concat').id)!, job(join.id))).toBe(true);
    expect(video2.id).not.toBe(video.id);
  });

  it('reads the node or job a storage key came from', () => {
    expect(keyRef('outfit/p-1/uploads/node-1.png')).toBe('upload:node-1');
    expect(keyRef('outfit/p-1/job-1/x-1/output.mp4')).toBe('job:job-1');
    expect(keyRef('elsewhere/a.png')).toBeNull();
    expect(keyRef(undefined)).toBeNull();
  });
});

describe('previewReset', () => {
  /** Segment 1 chosen through to its frame, segment 2 image chosen and its video running. */
  function progressed() {
    const s = seeded(1);
    s.server.complete(s.n('image', 1));
    s.server.complete(s.n('video', 1));
    s.server.cutAndFinish(s.n('frame', 1), 6);
    s.server.complete(s.n('image', 2));
    s.server.run(s.n('video', 2).id);
    return s;
  }

  it('lists what choosing another variant clears downstream, upstream first, and nothing for the chosen one', () => {
    const { server, n, view } = progressed();
    const other = server.finish(server.run(n('image', 1).id).id);
    const p = view();
    const names = nodeNames(p);
    const entries = previewReset(p, { kind: 'accept', job: p.jobs.find((j) => j.id === other.id)! });
    expect(entries.map((e) => names.get(e.nodeId))).toEqual(['Gen video 1', 'Cắt frame', 'Gen ảnh 2', 'Gen video 2']);
    expect(previewLines(p, entries)).toEqual([
      'Gen video 1: bản đã chọn',
      'Cắt frame: bản đã chọn, điểm cắt',
      'Gen ảnh 2: bản đã chọn',
      'Gen video 2: huỷ 1 job đang chờ hoặc chạy',
    ]);
    const chosen = p.jobs.find((j) => j.id === nodeById(p, n('image', 1).id)!.output_job_id)!;
    expect(previewReset(p, { kind: 'accept', job: chosen })).toEqual([]);
  });

  it('a cut resets only downstream and only when it moves; a wire resets its target too', () => {
    const { n, view } = progressed();
    const p = view();
    const names = nodeNames(p);
    const named = (entries: ReturnType<typeof previewReset>) => entries.map((e) => names.get(e.nodeId));
    expect(previewReset(p, { kind: 'cut', nodeId: n('frame', 1).id, seconds: 6 })).toEqual([]);
    expect(named(previewReset(p, { kind: 'cut', nodeId: n('frame', 1).id, seconds: 5 }))).toEqual(['Gen ảnh 2', 'Gen video 2']);
    expect(named(previewReset(p, { kind: 'cut', nodeId: n('frame', 1).id, seconds: null }))).toEqual(['Gen ảnh 2', 'Gen video 2']);
    expect(named(previewReset(p, { kind: 'connect', targetId: n('image', 2).id }))).toEqual(['Gen ảnh 2', 'Gen video 2']);
    const subject = p.edges.find((e) => e.target_id === n('image', 2).id && e.slot === 'subject')!;
    expect(named(previewReset(p, { kind: 'disconnect', edgeId: subject.id }))).toEqual(['Gen ảnh 2', 'Gen video 2']);
    // Deleting the frame resets what it fed, not the frame itself.
    expect(named(previewReset(p, { kind: 'delete', nodeId: n('frame', 1).id }))).toEqual(['Gen ảnh 2', 'Gen video 2']);
    // Nothing chosen on the join: reordering it clears nothing.
    expect(previewReset(p, { kind: 'reorder', nodeId: n('concat').id })).toEqual([]);
  });

  it('names nodes by type, numbered left to right, and words the server reset list', () => {
    const { n, view } = seeded(2);
    const p = view();
    const names = nodeNames(p);
    expect(names.get(n('character').id)).toBe('Ảnh nhân vật');
    expect(names.get(n('outfit', 2).id)).toBe('Ảnh outfit 2');
    expect(names.get(n('image', 3).id)).toBe('Gen ảnh 3');
    expect(names.get(n('concat').id)).toBe('Ghép video');
    expect(
      describeReset(
        [
          { node_id: n('video', 1).id, cleared: ['output'], cancelled_job_ids: [] },
          { node_id: n('frame', 1).id, cleared: ['output', 'cut'], cancelled_job_ids: ['j-1'] },
        ],
        names,
      ),
    ).toBe('Đã xoá: Gen video 1: bản đã chọn; Cắt frame 1: bản đã chọn, điểm cắt, đã huỷ 1 job.');
    expect(describeReset([], names)).toBeNull();
  });
});

describe('previewReset against the reset the server answers', () => {
  /** Every node chosen through to a chosen join, and one open job downstream. */
  function full() {
    const s = seeded(1);
    s.server.complete(s.n('image', 1));
    s.server.complete(s.n('video', 1));
    s.server.cutAndFinish(s.n('frame', 1), 6);
    s.server.complete(s.n('image', 2));
    s.server.complete(s.n('video', 2));
    s.n('concat').transition = 'flash';
    s.server.accept(s.server.finish(s.server.run(s.n('concat').id).id).id);
    s.server.run(s.n('video', 2).id);
    return s;
  }
  const ids = (entries: ReadonlyArray<{ nodeId: string } | { node_id: string }>) =>
    entries.map((e) => ('nodeId' in e ? e.nodeId : e.node_id));

  it('names the same nodes, in the same order, for every kind of action', () => {
    const cases: Array<[string, (s: ReturnType<typeof full>) => { preview: ReturnType<typeof previewReset>; reset: () => Array<{ node_id: string }> }]> = [
      ['accept', (s) => {
        const job = s.server.finish(s.server.run(s.n('image', 1).id).id);
        const p = s.view();
        return { preview: previewReset(p, { kind: 'accept', job: p.jobs.find((j) => j.id === job.id)! }), reset: () => s.server.accept(job.id).reset };
      }],
      ['cut', (s) => ({ preview: previewReset(s.view(), { kind: 'cut', nodeId: s.n('frame', 1).id, seconds: 5 }), reset: () => s.server.setCut(s.n('frame', 1).id, 5).reset })],
      ['no cut', (s) => ({ preview: previewReset(s.view(), { kind: 'cut', nodeId: s.n('frame', 1).id, seconds: null }), reset: () => s.server.setCut(s.n('frame', 1).id, null).reset })],
      ['connect', (s) => ({ preview: previewReset(s.view(), { kind: 'connect', targetId: s.n('image', 1).id }), reset: () => s.server.connect(s.n('outfit', 1), s.n('image', 1), 'outfit').reset })],
      ['disconnect', (s) => {
        const p = s.view();
        const edge = p.edges.find((e) => e.target_id === s.n('video', 1).id)!;
        return { preview: previewReset(p, { kind: 'disconnect', edgeId: edge.id }), reset: () => s.server.deleteEdgeFor(s.n('video', 1), 'image').reset };
      }],
    ];
    for (const [label, make] of cases) {
      const s = full();
      const { preview, reset } = make(s);
      expect(preview.length, label).toBeGreaterThan(0);
      expect(ids(preview), label).toEqual(ids(reset()));
    }
  });
});


describe('stepNumbers', () => {
  it('numbers the work nodes of the seeded chain in the order they run, and leaves the inputs out', () => {
    const { n, view } = seeded(2, true);
    const steps = stepNumbers(view());
    const chain = [n('image', 1), n('video', 1), n('frame', 1), n('image', 2), n('video', 2), n('frame', 2), n('image', 3), n('video', 3), n('concat')];
    expect(chain.map((node) => steps.get(node.id))).toEqual(chain.map((_, i) => i + 1));
    for (const input of [n('character'), n('background'), n('outfit', 1), n('outfit', 2)]) expect(steps.has(input.id)).toBe(false);
    expect(steps.size).toBe(chain.length);
  });

  it('follows the wires before the order the nodes were made in, and breaks ties by that order', () => {
    const { server, n, view } = seeded(1);
    const [character, image1, image2, concat] = [n('character'), n('image', 1), n('image', 2), n('concat')];
    // A node made last but wired in front of the first image comes before it.
    server.deleteEdgeFor(image1, 'subject');
    const before = server.addWork('image', 9000, 9000);
    server.connect(character, before, 'subject');
    server.connect(before, image1, 'subject');
    // A loose node made last has no wire to place it: it goes after every seeded step it ties with.
    const loose = server.addWork('video', -9000, -9000);
    const steps = stepNumbers(view());
    expect(steps.get(before.id)).toBe(1);
    expect(steps.get(image1.id)).toBe(2);
    expect(steps.get(image2.id)).toBeLessThan(steps.get(concat.id)!);
    expect(steps.get(loose.id)).toBe(steps.size);
    expect([...steps.values()].sort((a, b) => a - b)).toEqual([...Array(steps.size).keys()].map((i) => i + 1));
  });

  it('does not renumber when a node is dragged, even where the wires leave a tie', () => {
    const { server, n, view } = seeded(2, true);
    const image2 = n('image', 2);
    server.deleteEdgeFor(image2, 'subject');
    const before = stepNumbers(view());
    for (const at of [{ x: 0, y: 500 }, { x: 9000, y: -9000 }]) {
      Object.assign(server.node(image2.id), at);
      expect(stepNumbers(view())).toEqual(before);
    }
  });
});
