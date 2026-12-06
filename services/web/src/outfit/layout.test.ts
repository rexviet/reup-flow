import { describe, expect, it } from 'vitest';
import type { OutfitProject } from '../api/types';
import { FakeOutfitServer } from './fake-outfit-server';
import { arrangeGraph, DEFAULT_NODE_SIZE, type NodeSize } from './layout';

type Placed = ReadonlyMap<string, { x: number; y: number }>;

function seeded(outfits = 2, background = false) {
  const server = new FakeOutfitServer();
  server.seed('Test', outfits, background);
  return { server, n: server.nodeOf.bind(server), view: (): OutfitProject => server.view() };
}

/** Sizes that differ per node, as measured cards do (a card with variants is taller, some wider than the default). */
function unevenSizes(p: OutfitProject): Map<string, NodeSize> {
  return new Map(p.nodes.map((node, i) => [node.id, { width: i % 5 === 0 ? 560 : 260 + (i % 3) * 20, height: 180 + (i % 4) * 70 }]));
}

const sizeOf = (sizes: ReadonlyMap<string, NodeSize>, id: string) => sizes.get(id) ?? DEFAULT_NODE_SIZE;

/** Every wire leaves a node's right edge and enters a node that starts further right. */
function expectWiresLeftToRight(p: OutfitProject, at: Placed, sizes: ReadonlyMap<string, NodeSize>) {
  for (const e of p.edges) {
    const s = at.get(e.source_id)!;
    expect(s.x + sizeOf(sizes, e.source_id).width).toBeLessThan(at.get(e.target_id)!.x);
  }
}

function expectNoOverlap(p: OutfitProject, at: Placed, sizes: ReadonlyMap<string, NodeSize>) {
  const boxes = p.nodes.map((node) => ({ id: node.id, ...at.get(node.id)!, ...sizeOf(sizes, node.id) }));
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
    }
  }
}

/** The project with the arranged positions written back, as the server would echo them. */
const withPositions = (p: OutfitProject, at: Placed): OutfitProject => ({
  ...p,
  nodes: p.nodes.map((node) => ({ ...node, ...at.get(node.id)! })),
});

describe('arrangeGraph', () => {
  it('places every node right of each node it depends on, without overlaps, for the seeded chain', () => {
    for (const background of [false, true]) {
      const { view } = seeded(3, background);
      const p = view();
      for (const sizes of [new Map<string, NodeSize>(), unevenSizes(p)]) {
        const at = arrangeGraph(p, sizes);
        expect([...at.keys()].sort()).toEqual(p.nodes.map((node) => node.id).sort());
        expectWiresLeftToRight(p, at, sizes);
        expectNoOverlap(p, at, sizes);
      }
    }
  });

  it('puts a source in the column just before its first consumer, above the work node it shares it with', () => {
    const { n, view } = seeded(2);
    const p = view();
    const at = arrangeGraph(p, new Map());
    const columns = [...new Set([...at.values()].map((xy) => xy.x))].sort((a, b) => a - b);
    const column = (id: string) => columns.indexOf(at.get(id)!.x);

    // character → image 1 → video 1 → frame 1 → image 2 → ... → join, one column each.
    const chain = [n('character'), n('image', 1), n('video', 1), n('frame', 1), n('image', 2), n('video', 2), n('frame', 2), n('image', 3), n('video', 3), n('concat')];
    expect(chain.map((node) => column(node.id))).toEqual(chain.map((_, i) => i));
    // Outfit k feeds image k+1, so it shares the column of frame k, on top.
    for (const k of [1, 2]) {
      expect(column(n('outfit', k).id)).toBe(column(n('image', k + 1).id) - 1);
      expect(column(n('outfit', k).id)).toBe(column(n('frame', k).id));
      expect(at.get(n('outfit', k).id)!.y).toBeLessThan(at.get(n('frame', k).id)!.y);
    }
  });

  it('breaks a tie between nodes made together by creation, not by where they stand now', () => {
    const { server, n, view } = seeded(1, true);
    const [character, background] = [n('character'), n('background')];
    for (const y of [-9000, 0, 9000]) {
      Object.assign(server.node(background.id), { x: 0, y });
      const at = arrangeGraph(view(), new Map());
      expect(at.get(background.id)!.x).toBe(at.get(character.id)!.x);
      expect(at.get(character.id)!.y).toBeLessThan(at.get(background.id)!.y);
    }
  });

  it('handles nodes the user added and removed: a branch, a loose node, a broken chain', () => {
    const { server, n, view } = seeded(2);
    const [character, image1] = [n('character'), n('image', 1)];
    // A second image from the character, with its own video, into the join.
    const branch = server.addWork('image');
    server.connect(character, branch, 'subject');
    const branchVideo = server.addWork('video');
    server.connect(branch, branchVideo, 'image');
    // A node nobody wired yet.
    const loose = server.addWork('frame');
    // The chain broken in the middle.
    server.deleteEdgeFor(n('image', 3), 'subject');
    server.removeNode(n('video', 4));
    const p = view();

    for (const sizes of [new Map<string, NodeSize>(), unevenSizes(p)]) {
      const at = arrangeGraph(p, sizes);
      expect(at.size).toBe(p.nodes.length);
      expectWiresLeftToRight(p, at, sizes);
      expectNoOverlap(p, at, sizes);
    }
    const at = arrangeGraph(p, new Map());
    // The branch sits beside the chain it parallels, below the first image.
    expect(at.get(branch.id)!.x).toBe(at.get(image1.id)!.x);
    expect(at.get(branch.id)!.y).toBeGreaterThan(at.get(image1.id)!.y);
    expect(at.get(loose.id)!.x).toBe(at.get(character.id)!.x);
  });

  it('stacks a column in a stable order: ties keep the order the server lists the nodes in, whatever the current positions', () => {
    const { server, n, view } = seeded(1);
    const [character, image1] = [n('character'), n('image', 1)];
    const first = server.addWork('image', 5000, 5000);
    const second = server.addWork('image', -5000, -5000);
    server.connect(character, first, 'subject');
    server.connect(character, second, 'subject');
    const p = view();
    const at = arrangeGraph(p, new Map());
    const stack = [image1, first, second].map((node) => node.id);
    // Same column, listed order top to bottom (the seeded image, then the two added ones).
    expect(new Set(stack.map((id) => at.get(id)!.x)).size).toBe(1);
    const ys = stack.map((id) => at.get(id)!.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    expect(new Set(ys).size).toBe(3);

    // Moving nodes around first changes nothing, and arranging twice is the same as once.
    // Through the server, which lists nodes partly by position.
    server.nodes.forEach((node, i) => Object.assign(node, { x: (i * 7919) % 1000, y: (i * 104729) % 1000 }));
    expect(arrangeGraph(view(), new Map())).toEqual(at);
    expect(arrangeGraph(withPositions(p, at), new Map())).toEqual(at);
  });

  it('orders a column by where its inputs sit, so wires do not cross', () => {
    const { server, n, view } = seeded(1);
    const character = n('character');
    // Two images from the character; the lower one's video is created first.
    const top = server.addWork('image');
    const bottom = server.addWork('image');
    server.connect(character, top, 'subject');
    server.connect(character, bottom, 'subject');
    const bottomVideo = server.addWork('video');
    const topVideo = server.addWork('video');
    server.connect(bottom, bottomVideo, 'image');
    server.connect(top, topVideo, 'image');
    const at = arrangeGraph(view(), new Map());
    expect(at.get(top.id)!.y).toBeLessThan(at.get(bottom.id)!.y);
    expect(at.get(topVideo.id)!.y).toBeLessThan(at.get(bottomVideo.id)!.y);
  });

  it('still places every node of a graph with a cycle (the server refuses one, the layout must not hang)', () => {
    const { n, view } = seeded(1);
    const p = view();
    const looped: OutfitProject = {
      ...p,
      edges: [...p.edges, { id: 'loop', source_id: n('frame', 1).id, target_id: n('image', 1).id, slot: 'subject', position: 0 }],
    };
    const at = arrangeGraph(looped, new Map());
    expect(at.size).toBe(p.nodes.length);
    expectNoOverlap(looped, at, new Map());
  });
});
