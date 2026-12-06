import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeOutfitServer } from './fake-outfit-server';
import { OutfitCanvas } from './OutfitCanvas';
import { stubReactFlowDom } from './react-flow-test-stubs';
import { useOutfitGraph } from './useOutfitGraph';

let server: FakeOutfitServer;
let unstub: () => void;
const originalFetch = global.fetch;

beforeEach(() => {
  unstub = stubReactFlowDom();
  vi.stubEnv('VITE_API_BASE_URL', 'http://api.test');
  vi.stubEnv('VITE_API_KEY', 'test-key');
  server = new FakeOutfitServer();
  global.fetch = vi.fn(server.fetch) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.unstubAllEnvs();
  unstub();
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

describe('OutfitCanvas', () => {
  it('draws every node and wire of the seeded graph', async () => {
    const p = server.seed('Hai bộ', 2, true);
    const { container } = render(<OutfitCanvas projectId={p.id} />);
    await flush();

    // character, background, 2 outfits; 3 image, 3 video, 2 frame; 1 join.
    expect(screen.getAllByTestId('outfit-node')).toHaveLength(p.nodes.length);
    expect(p.nodes).toHaveLength(13);
    expect(container.querySelectorAll('.react-flow__edge')).toHaveLength(p.edges.length);
    expect(screen.getByRole('region', { name: 'Gen ảnh 1' })).toBeVisible();
    expect(screen.getByRole('toolbar', { name: 'Thêm node' })).toBeInTheDocument();
    // The join's clip wires carry their order.
    expect(screen.getAllByText(/^clip \d$/).map((e) => e.textContent)).toEqual(['clip 1', 'clip 2', 'clip 3']);
  });

  it('removes a selected wire after confirming what it resets', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    const wire = server.edges.find((e) => e.target_id === server.nodeOf('video', 1).id)!;
    const { container } = render(<OutfitCanvas projectId={p.id} />);
    await flush();

    fireEvent.click(container.querySelector(`[data-id="${wire.id}"]`)!);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Gỡ dây' }));
    await flush();
    const ask = screen.getByRole('alertdialog');
    expect(ask).toHaveTextContent('Gen video 1: bản đã chọn');
    fireEvent.click(within(ask).getByRole('button', { name: 'Xác nhận' }));
    await flush();
    expect(server.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/api/dashboard/outfit/edges/${wire.id}`]);
    expect(container.querySelector(`[data-id="${wire.id}"]`)).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Gen video 1' })).getByTestId('run-reason')).toHaveTextContent('Chưa nối ô "Ảnh".');
  });
  it('sends a Delete key on a selected node through the confirm, and ignores it while a panel is open', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    const { container } = render(<OutfitCanvas projectId={p.id} />);
    await flush();
    const wrapper = () => container.querySelector(`.react-flow__node[data-id="${image.id}"]`)!;

    fireEvent.click(within(screen.getByRole('region', { name: 'Gen ảnh 1' })).getByRole('button', { name: 'Sửa prompt' }));
    await flush();
    expect(wrapper()).toHaveClass('selected');
    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' });
    await flush();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' });
    await flush();
    const ask = screen.getByRole('alertdialog');
    expect(ask).toHaveTextContent('Xoá node “Gen ảnh 1”');
    fireEvent.click(within(ask).getByRole('button', { name: 'Hủy' }));
    await flush();
    expect(server.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    // Refused locally: the node is still drawn.
    expect(wrapper()).not.toBeNull();
  });
});

describe('Sắp xếp lại', () => {
  it('saves a left-to-right layout without asking, one position per moved node, and moves nothing the second time', async () => {
    const p = server.seed('Hai bộ', 2, true);
    // A node the user added in the way, wired into the chain.
    const extra = server.addWork('image', 0, 0);
    server.connect(server.nodeOf('character'), extra, 'subject');
    const before = server.view();
    render(<OutfitCanvas projectId={p.id} />);
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'Sắp xếp lại' }));
    await flush();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const patches = server.calls.filter((c) => c.method === 'PATCH');
    expect(patches.length).toBeGreaterThan(0);
    // Only positions: nothing a reset hangs on.
    for (const c of patches) expect(Object.keys(c.body as object).sort()).toEqual(['x', 'y']);
    expect(new Set(patches.map((c) => c.path)).size).toBe(patches.length);
    expect(server.calls.filter((c) => c.method !== 'PATCH' && c.method !== 'GET' && !c.path.startsWith('/api/dashboard/media-links/'))).toEqual([]);
    const moved = before.nodes.filter((n) => {
      const now = server.node(n.id);
      return now.x !== n.x || now.y !== n.y;
    });
    expect(patches.map((c) => c.path).sort()).toEqual(moved.map((n) => `/api/dashboard/outfit/nodes/${n.id}`).sort());

    // Every wire now runs left to right, and no two nodes share a place.
    for (const e of server.edges) expect(server.node(e.source_id).x).toBeLessThan(server.node(e.target_id).x);
    expect(new Set(server.nodes.map((n) => `${n.x},${n.y}`)).size).toBe(server.nodes.length);
    expect(screen.queryByTestId('action-error')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Sắp xếp lại' }));
    await flush();
    expect(server.calls.filter((c) => c.method === 'PATCH')).toHaveLength(patches.length);
  });

  it('holds other actions while it saves, and puts every node back when the saves are refused', async () => {
    const p = server.seed('Một bộ', 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    global.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.method !== 'PATCH') return server.fetch(input, init);
      await gate;
      return new Response(JSON.stringify({ message: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const { container } = render(<OutfitCanvas projectId={p.id} />);
    await flush();
    const placeOf = (id: string) => (container.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement).style.transform;
    const image = server.nodeOf('image', 1);
    const saved = placeOf(image.id);

    fireEvent.click(screen.getByRole('button', { name: 'Sắp xếp lại' }));
    await flush();
    expect(placeOf(image.id)).not.toBe(saved);
    expect(screen.getByRole('button', { name: 'Đang sắp xếp…' })).toBeDisabled();
    expect(within(screen.getByRole('region', { name: 'Gen ảnh 1' })).getByRole('button', { name: 'Chạy' })).toBeDisabled();
    expect(within(screen.getByRole('toolbar', { name: 'Thêm node' })).getByRole('button', { name: 'Gen ảnh' })).toBeDisabled();

    release();
    await flush();
    expect(screen.getByTestId('action-error')).toHaveTextContent(/^Không lưu được vị trí: HTTP 500/);
    expect(screen.getByRole('button', { name: 'Sắp xếp lại' })).toBeEnabled();
    expect(placeOf(image.id)).toBe(saved);
    expect(server.node(image.id)).toMatchObject({ x: image.x, y: image.y });
  });
});

describe('useOutfitGraph positions', () => {
  it('keeps a dropped position until the server holds it, and puts a refused one back', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    const video = server.nodeOf('video', 1);
    const { result } = renderHook(() => useOutfitGraph(p.id));
    await flush();

    // The save is held back, as a slow server would: the dropped place stays meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    global.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.method === 'PATCH') await gate;
      return server.fetch(input, init);
    }) as unknown as typeof fetch;
    let pending!: Promise<string | null>;
    act(() => {
      pending = result.current.move([{ id: image.id, x: 40, y: 90 }]);
    });
    expect(result.current.positions).toEqual({ [image.id]: { x: 40, y: 90 } });
    expect(result.current.project!.nodes.find((n) => n.id === image.id)).toMatchObject({ x: image.x, y: image.y });

    let error: string | null = 'unset';
    release();
    await act(async () => {
      error = await pending;
    });
    expect(error).toBeNull();
    expect(server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ x: 40, y: 90 }]);
    expect(result.current.project!.nodes.find((n) => n.id === image.id)).toMatchObject({ x: 40, y: 90 });
    // The server holds it now: no local copy left.
    expect(result.current.positions).toEqual({});

    // A refused save of a node that still exists: it goes back to the server's place.
    global.fetch = vi.fn(async (input: string | URL, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? new Response(JSON.stringify({ message: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } })
        : server.fetch(input, init),
    ) as unknown as typeof fetch;
    let refused!: Promise<string | null>;
    act(() => {
      refused = result.current.move([{ id: video.id, x: 1, y: 2 }]);
    });
    expect(result.current.positions).toEqual({ [video.id]: { x: 1, y: 2 } });
    await act(async () => {
      error = await refused;
    });
    expect(error).toMatch(/^Không lưu được vị trí: HTTP 500/);
    expect(result.current.positions).toEqual({});
    expect(result.current.project!.nodes.find((n) => n.id === video.id)).toMatchObject({ x: video.x, y: video.y });
  });
});
