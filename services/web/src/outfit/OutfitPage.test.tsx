import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeOutfitServer } from './fake-outfit-server';
import { OutfitPage } from './OutfitPage';
import { stubReactFlowDom } from './react-flow-test-stubs';

let server: FakeOutfitServer;
const originalFetch = global.fetch;

beforeEach(() => {
  vi.stubEnv('VITE_API_BASE_URL', 'http://api.test');
  vi.stubEnv('VITE_API_KEY', 'test-key');
  server = new FakeOutfitServer();
  global.fetch = vi.fn(server.fetch) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.unstubAllEnvs();
  window.location.hash = '';
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

const png = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
const pick = (label: string | RegExp, ...files: File[]) => fireEvent.change(screen.getByLabelText(label), { target: { files } });

describe('OutfitPage new project', () => {
  it('sends the files in the order shown, after moving one, without a background', async () => {
    render(<OutfitPage />);
    await flush();
    fireEvent.change(screen.getByLabelText('Tên dự án'), { target: { value: 'Ba bộ' } });
    pick('Ảnh nhân vật', png('girl.png'));
    pick(/Trang phục \(theo thứ tự/, png('a.png'), png('b.png'));
    pick(/Trang phục \(theo thứ tự/, png('c.png'));
    expect(screen.getByText(/bộ prompt phông studio xám/)).toBeInTheDocument();
    expect(screen.getByText(/giữ nguyên trang phục gốc/)).toHaveTextContent('3 trang phục → 4 đoạn nhảy');
    fireEvent.click(screen.getByRole('button', { name: 'Đưa c.png lên' }));
    expect(screen.getAllByTestId('picked-outfit').map((li) => li.textContent)).toEqual([
      expect.stringContaining('1. a.png'),
      expect.stringContaining('2. c.png'),
      expect.stringContaining('3. b.png'),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Tạo dự án' }));
    await flush();
    expect(server.uploads).toEqual([{ name: ['Ba bộ'], character: ['girl.png'], outfits: ['a.png', 'c.png', 'b.png'] }]);
    const create = server.calls.find((c) => c.method === 'POST' && c.path.endsWith('/outfit/projects'))!;
    expect(create.body).toBeInstanceOf(FormData);
    // The browser sets the multipart boundary; a JSON content type would break the upload.
    const [, init] = vi.mocked(global.fetch).mock.calls.find(([url]) => String(url).endsWith('/outfit/projects'))!;
    expect((init as RequestInit).headers).not.toHaveProperty('Content-Type');
    expect(window.location.hash).toBe(`#/outfit/${server.project!.id}`);
    // The canvas opens on the seeded chain: the original outfit, then one segment per outfit.
    expect(server.nodes.filter((n) => n.type === 'image')).toHaveLength(4);
    expect(server.nodes.some((n) => n.type === 'background')).toBe(false);
  });

  it('sends the background and says it switches the prompt set', async () => {
    render(<OutfitPage />);
    await flush();
    fireEvent.change(screen.getByLabelText('Tên dự án'), { target: { value: 'Có nền' } });
    pick('Ảnh nhân vật', png('girl.png'));
    pick(/Ảnh nền/, png('beach.png'));
    pick(/Trang phục \(theo thứ tự/, png('a.png'), png('b.png'));
    expect(screen.getByText(/bộ prompt cho ảnh nền/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ a.png' }));
    fireEvent.click(screen.getByRole('button', { name: 'Tạo dự án' }));
    await flush();
    expect(server.uploads).toEqual([{ name: ['Có nền'], character: ['girl.png'], outfits: ['b.png'], background: ['beach.png'] }]);
    expect(server.nodes.filter((n) => n.type === 'background')).toHaveLength(1);
  });

  it('cannot create without a character or an outfit', async () => {
    render(<OutfitPage />);
    await flush();
    fireEvent.change(screen.getByLabelText('Tên dự án'), { target: { value: 'X' } });
    pick(/Trang phục \(theo thứ tự/, png('a.png'));
    expect(screen.getByRole('button', { name: 'Tạo dự án' })).toBeDisabled();
    pick('Ảnh nhân vật', png('girl.png'));
    expect(screen.getByRole('button', { name: 'Tạo dự án' })).toBeEnabled();
  });

  it('lists projects and deletes one only after confirming', async () => {
    const p = server.seed('Dự án cũ', 3, true);
    render(<OutfitPage />);
    await flush();
    const row = screen.getByTestId('outfit-project-row');
    expect(within(row).getByRole('link', { name: 'Dự án cũ' })).toHaveAttribute('href', `#/outfit/${p.id}`);
    expect(row).toHaveTextContent(`${p.nodes.length} node`);

    fireEvent.click(within(row).getByRole('button', { name: 'Xoá' }));
    await flush();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Hủy' }));
    await flush();
    expect(server.calls.some((c) => c.method === 'DELETE')).toBe(false);

    fireEvent.click(within(screen.getByTestId('outfit-project-row')).getByRole('button', { name: 'Xoá' }));
    await flush();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Xác nhận' }));
    await flush();
    expect(server.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/api/dashboard/outfit/projects/${p.id}`]);
    expect(screen.getByText('Chưa có dự án nào.')).toBeInTheDocument();
  });
});

describe('OutfitPage project route', () => {
  it('opens a project on its canvas', async () => {
    const unstub = stubReactFlowDom();
    try {
      const p = server.seed('Một bộ', 1);
      render(<OutfitPage projectId={p.id} />);
      expect(await screen.findByRole('heading', { name: 'Một bộ' })).toBeInTheDocument();
      expect(await screen.findByRole('region', { name: 'Gen ảnh 1' })).toBeInTheDocument();
    } finally {
      unstub();
    }
  });
});
