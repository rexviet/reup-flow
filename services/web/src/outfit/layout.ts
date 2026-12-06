import type { OutfitProject } from '../api/types';
import { byCreation } from './graph';

/**
 * "Sắp xếp lại": the graph laid out left to right by data flow. Each node goes in a column one
 * past the furthest node it depends on (longest-path layering), so every wire runs to the right;
 * a node with no inputs (an uploaded image, a node not wired yet) moves up to the column just
 * before its first consumer, so its wire stays short. A column is stacked top to bottom: nodes
 * without inputs first, then by the height of their inputs (fewer crossing wires), ties oldest
 * node first (`byCreation`). Current positions are never read, so arranging twice gives the
 * same picture.
 */

export interface NodeSize {
  width: number;
  height: number;
}

/** The size of a card React Flow has not measured yet: the card width and a tall-ish card. */
export const DEFAULT_NODE_SIZE: NodeSize = { width: 288, height: 300 };
export const COLUMN_GAP = 80;
export const ROW_GAP = 40;

export function arrangeGraph(
  p: Pick<OutfitProject, 'nodes' | 'edges'>,
  sizes: ReadonlyMap<string, NodeSize>,
): Map<string, { x: number; y: number }> {
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const edges = p.edges.filter((e) => byId.has(e.source_id) && byId.has(e.target_id) && e.source_id !== e.target_id);
  const inputsOf = new Map(p.nodes.map((n) => [n.id, [] as string[]]));
  const outputsOf = new Map(p.nodes.map((n) => [n.id, [] as string[]]));
  for (const e of edges) {
    inputsOf.get(e.target_id)!.push(e.source_id);
    outputsOf.get(e.source_id)!.push(e.target_id);
  }

  // Longest path from the sources, in topological order.
  const layer = new Map<string, number>();
  const waiting = new Map(p.nodes.map((n) => [n.id, inputsOf.get(n.id)!.length]));
  const ready = p.nodes.filter((n) => waiting.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    const at = Math.max(-1, ...inputsOf.get(id)!.map((s) => layer.get(s) ?? -1)) + 1;
    layer.set(id, at);
    for (const t of outputsOf.get(id)!) {
      const left = waiting.get(t)! - 1;
      waiting.set(t, left);
      if (left === 0) ready.push(t);
    }
  }
  // Only a cycle leaves nodes behind (the server refuses one); they share the last column.
  const behind = p.nodes.filter((n) => !layer.has(n.id)).map((n) => n.id);
  if (behind.length > 0) {
    const last = Math.max(-1, ...layer.values()) + 1;
    for (const id of behind) layer.set(id, last);
    order.push(...behind);
  }

  // A source moves right, next to its nearest consumer.
  for (const id of order) {
    const consumers = outputsOf.get(id)!;
    if (inputsOf.get(id)!.length === 0 && consumers.length > 0) {
      layer.set(id, Math.min(...consumers.map((t) => layer.get(t)!)) - 1);
    }
  }

  const size = (id: string) => sizes.get(id) ?? DEFAULT_NODE_SIZE;
  const columns: string[][] = [];
  for (const n of p.nodes) (columns[layer.get(n.id)!] ??= []).push(n.id);

  const placed = new Map<string, { x: number; y: number }>();
  const centre = (id: string) => placed.get(id)!.y + size(id).height / 2;
  let x = 0;
  for (const column of columns) {
    if (!column) continue;
    const keyed = column.map((id) => {
      const known = inputsOf.get(id)!.filter((s) => placed.has(s));
      const level = known.length === 0 ? -Infinity : known.reduce((sum, s) => sum + centre(s), 0) / known.length;
      return { id, level };
    });
    keyed.sort((a, b) => (a.level === b.level ? byCreation(byId.get(a.id)!, byId.get(b.id)!) : a.level - b.level));
    let y = 0;
    for (const { id } of keyed) {
      placed.set(id, { x, y });
      y += Math.ceil(size(id).height) + ROW_GAP;
    }
    x += Math.ceil(Math.max(...column.map((id) => size(id).width))) + COLUMN_GAP;
  }
  return placed;
}
