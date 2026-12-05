import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeOutfitServer } from './fake-outfit-server';
import { OUTFIT_POLL_MS } from './graph';
import { OutfitCanvas } from './OutfitCanvas';
import { stubReactFlowDom } from './react-flow-test-stubs';

let server: FakeOutfitServer;
let unstub: () => void;
const originalFetch = global.fetch;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-12-03T10:00:00.000Z'));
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
  vi.useRealTimers();
});

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(projectId: string) {
  const view = render(<OutfitCanvas projectId={projectId} />);
  await settle();
  return view;
}

const node = (name: string) => screen.getByRole('region', { name });
const sent = (method: string, pattern: RegExp) => server.calls.filter((c) => c.method === method && pattern.test(c.path));
const dialog = () => screen.getByRole('alertdialog');

describe('step numbers', () => {
  it('numbers every work node in the order it runs, and no input node', async () => {
    const p = server.seed('Hai bộ', 2, true);
    await mount(p.id);
    const step = (name: string) => within(node(name)).queryByTestId('step-badge')?.textContent ?? null;
    const chain = ['Gen ảnh 1', 'Gen video 1', 'Cắt frame 1', 'Gen ảnh 2', 'Gen video 2', 'Cắt frame 2', 'Gen ảnh 3', 'Gen video 3', 'Ghép video'];
    expect(chain.map(step)).toEqual(chain.map((_, i) => `Bước ${i + 1}`));
    for (const input of ['Ảnh nhân vật', 'Ảnh background', 'Ảnh outfit 1', 'Ảnh outfit 2']) expect(step(input)).toBeNull();
  });
});

describe('generating nodes', () => {
  it('runs once per click, and is disabled with the reason while an input is missing', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    await mount(p.id);

    const video = within(node('Gen video 1'));
    expect(video.getByRole('button', { name: 'Chạy' })).toBeDisabled();
    expect(video.getByTestId('run-reason')).toHaveTextContent('Node Gen ảnh nguồn chưa có kết quả được chọn.');
    expect(within(node('Gen ảnh 1')).getByTestId('mode-badge')).toHaveTextContent('START');
    expect(within(node('Gen ảnh 2')).getByTestId('mode-badge')).toHaveTextContent('SWAP');

    fireEvent.click(within(node('Gen ảnh 1')).getByRole('button', { name: 'Chạy' }));
    await settle();
    expect(sent('POST', new RegExp(`/nodes/${image.id}/run$`))).toHaveLength(1);
    // A second run while one is open is not offered.
    expect(within(node('Gen ảnh 1')).getByRole('button', { name: 'Chạy' })).toBeDisabled();
    expect(within(node('Gen ảnh 1')).getByTestId('variant')).toHaveTextContent('Đang chờ worker');

    server.finish(server.latest(image.id).id);
    await settle(OUTFIT_POLL_MS);
    await settle();
    const variant = within(node('Gen ảnh 1')).getByTestId('variant');
    expect(variant).toHaveTextContent('Xong');
    expect(within(variant).getByRole('img')).toHaveAttribute('src', expect.stringContaining(`/media/outfit_job-${server.latest(image.id).id}`));
    fireEvent.click(within(node('Gen ảnh 1')).getByRole('button', { name: 'Chạy' }));
    await settle();
    expect(sent('POST', new RegExp(`/nodes/${image.id}/run$`))).toHaveLength(2);
    // Nothing else queued paid work.
    expect(sent('POST', /\/run$/)).toHaveLength(2);
  });

  it('asks before choosing a variant that resets downstream; cancel sends nothing, confirm shows the reset', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    server.complete(image);
    server.complete(server.nodeOf('video', 1));
    const other = server.finish(server.run(image.id).id);
    await mount(p.id);

    const variant = within(node('Gen ảnh 1'))
      .getAllByTestId('variant')
      .find((v) => v.dataset.jobId === other.id)!;
    fireEvent.click(within(variant).getByRole('button', { name: 'Dùng bản này' }));
    await settle();
    expect(dialog()).toHaveTextContent('Gen video 1: bản đã chọn');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Hủy' }));
    await settle();
    expect(sent('POST', /\/accept$/)).toHaveLength(0);

    fireEvent.click(within(variant).getByRole('button', { name: 'Dùng bản này' }));
    await settle();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Xác nhận' }));
    await settle();
    expect(sent('POST', new RegExp(`/jobs/${other.id}/accept$`))).toHaveLength(1);
    expect(screen.getByTestId('reset-notice')).toHaveTextContent('Đã xoá: Gen video 1: bản đã chọn.');
    expect(server.nodeOf('image', 1).output_job_id).toBe(other.id);
    expect(within(node('Gen video 1')).getByTestId('stale-note')).toBeInTheDocument();
  });

  it('sends no other action while a confirm is open, and runs again once it is answered', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    const video = server.nodeOf('video', 1);
    server.complete(image);
    server.complete(video);
    const other = server.finish(server.run(image.id).id);
    await mount(p.id);

    const variant = within(node('Gen ảnh 1'))
      .getAllByTestId('variant')
      .find((v) => v.dataset.jobId === other.id)!;
    fireEvent.click(within(variant).getByRole('button', { name: 'Dùng bản này' }));
    await settle();
    expect(dialog()).toBeInTheDocument();
    // The Run button is not disabled yet (nothing is sent while the question is open).
    const run = within(node('Gen video 1')).getByRole('button', { name: 'Chạy' });
    expect(run).toBeEnabled();
    fireEvent.click(run);
    await settle();
    expect(sent('POST', /\/run$/)).toHaveLength(0);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Hủy' }));
    await settle();
    expect(sent('POST', /\/accept$/)).toHaveLength(0);
    fireEvent.click(within(node('Gen video 1')).getByRole('button', { name: 'Chạy' }));
    await settle();
    expect(sent('POST', new RegExp(`/nodes/${video.id}/run$`))).toHaveLength(1);
  });

  it('marks a variant built from old inputs and does not offer it', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    const oldVideo = server.finish(server.run(server.nodeOf('video', 1).id).id);
    server.complete(server.nodeOf('image', 1));
    await mount(p.id);
    const variant = within(node('Gen video 1')).getByTestId('variant');
    expect(variant.dataset.jobId).toBe(oldVideo.id);
    expect(within(variant).getByTestId('stale-note')).toHaveTextContent('đầu vào cũ');
    expect(within(variant).getByRole('button', { name: 'Dùng bản này' })).toBeDisabled();
  });

  it('edits the prompt in a panel: saves it, and fills the default for the current wiring', async () => {
    const p = server.seed('Có nền', 1, true);
    const swap = server.nodeOf('image', 2);
    await mount(p.id);
    expect(within(node('Gen ảnh 1')).getByTestId('prompt-preview')).toHaveTextContent('START_ORIGINAL_BG');
    fireEvent.click(within(node('Gen ảnh 2')).getByRole('button', { name: 'Sửa prompt' }));
    let panel = within(screen.getByRole('dialog', { name: 'Prompt của Gen ảnh 2' }));
    expect(panel.getByRole('textbox', { name: 'Prompt' })).toHaveValue('SWAP_BG');
    expect(panel.getByRole('button', { name: 'Prompt mặc định' })).toBeDisabled();
    expect(panel.getByRole('button', { name: 'Lưu prompt' })).toBeDisabled();

    fireEvent.change(panel.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'Mặc váy đỏ' } });
    fireEvent.click(panel.getByRole('button', { name: 'Lưu prompt' }));
    await settle();
    expect(sent('PATCH', new RegExp(`/nodes/${swap.id}$`)).map((c) => c.body)).toEqual([{ prompt: 'Mặc váy đỏ' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(node('Gen ảnh 2')).getByTestId('prompt-preview')).toHaveTextContent('Mặc váy đỏ');

    fireEvent.click(within(node('Gen ảnh 2')).getByRole('button', { name: 'Sửa prompt' }));
    panel = within(screen.getByRole('dialog', { name: 'Prompt của Gen ảnh 2' }));
    fireEvent.click(panel.getByRole('button', { name: 'Prompt mặc định' }));
    expect(panel.getByRole('textbox', { name: 'Prompt' })).toHaveValue('SWAP_BG');
    // Closing without saving sends nothing.
    fireEvent.click(panel.getByRole('button', { name: 'Bỏ thay đổi' }));
    await settle();
    expect(sent('PATCH', /\/nodes\//)).toHaveLength(1);
    expect(server.nodeOf('image', 2).prompt).toBe('Mặc váy đỏ');
  });

  it('shows a failed job with the provider error and the cookie hint for a dead session, and cancels an open one', async () => {
    const p = server.seed('Một bộ', 1);
    const image = server.nodeOf('image', 1);
    server.fail(server.run(image.id).id, 'muse2api 401: upstream_auth_failed, import fresh cookies');
    const open = server.run(image.id);
    await mount(p.id);
    const failed = within(node('Gen ảnh 1'))
      .getAllByTestId('variant')
      .find((v) => v.dataset.jobId !== open.id)!;
    expect(within(failed).getByRole('alert')).toHaveTextContent('upstream_auth_failed');
    expect(within(failed).getByTestId('cookie-hint')).toBeInTheDocument();

    fireEvent.click(within(node('Gen ảnh 1')).getByRole('button', { name: 'Huỷ' }));
    await settle();
    expect(sent('POST', new RegExp(`/jobs/${open.id}/cancel$`))).toHaveLength(1);
    expect(server.job(open.id).state).toBe('cancelled');
  });
});

describe('frame node', () => {
  it('sends the middle of the picked frame and shows the extracted frame once its job is done', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    const frame = server.nodeOf('frame', 1);
    await mount(p.id);

    expect(within(node('Cắt frame')).getByTestId('frame-cut')).toHaveTextContent('Chưa có điểm cắt.');
    fireEvent.click(within(node('Cắt frame')).getByRole('button', { name: 'Chọn điểm cắt' }));
    const picker = screen.getByRole('dialog', { name: 'Điểm cắt của Cắt frame' });
    fireEvent.change(within(picker).getByRole('slider', { name: 'Thời điểm cắt' }), { target: { value: '144' } });
    fireEvent.click(within(picker).getByRole('button', { name: 'Đặt điểm cắt tại đây' }));
    await settle();
    // Nothing downstream was chosen, so nothing to confirm.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent('PUT', new RegExp(`/nodes/${frame.id}/cut$`)).map((c) => c.body)).toEqual([{ seconds: 144.5 / 24 }]);
    expect(within(node('Cắt frame')).getByTestId('frame-result')).toHaveTextContent('Đang chờ worker');

    server.finish(server.latest(frame.id).id);
    await settle(OUTFIT_POLL_MS);
    await settle();
    const result = within(node('Cắt frame')).getByTestId('frame-result');
    expect(within(result).getByRole('img', { name: 'Frame đã cắt' })).toHaveAttribute(
      'src',
      expect.stringContaining(`/media/outfit_job-${server.latest(frame.id).id}`),
    );
    // The swap image now has its subject.
    expect(within(node('Gen ảnh 2')).queryByTestId('run-reason')).toBeNull();
  });

  it('asks before moving a cut that downstream work was built on', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    server.cutAndFinish(server.nodeOf('frame', 1), 6);
    server.complete(server.nodeOf('image', 2));
    await mount(p.id);
    fireEvent.click(within(node('Cắt frame')).getByRole('button', { name: 'Bỏ điểm cắt' }));
    await settle();
    expect(dialog()).toHaveTextContent('Gen ảnh 2: bản đã chọn');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Xác nhận' }));
    await settle();
    expect(sent('PUT', /\/cut$/).map((c) => c.body)).toEqual([{ seconds: null }]);
    expect(server.nodeOf('image', 2).output_job_id).toBeNull();
  });
});

describe('join node', () => {
  it('reorders clips, sends the transition before Run, and downloads the joined mp4', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    server.cutAndFinish(server.nodeOf('frame', 1), 6);
    server.complete(server.nodeOf('image', 2));
    server.complete(server.nodeOf('video', 2));
    const concat = server.nodeOf('concat');
    await mount(p.id);
    const card = () => within(node('Ghép video'));
    expect(card().getAllByTestId('clip').map((c) => c.textContent)).toEqual([
      expect.stringContaining('1. Cắt frame (đến 6.00 s)'),
      expect.stringContaining('2. Gen video 2 (cả clip)'),
    ]);
    expect(card().getByTestId('run-reason')).toHaveTextContent('Chọn kiểu chuyển cảnh trước khi ghép.');

    const [frameClip, videoClip] = server.edges.filter((e) => e.target_id === concat.id).sort((a, b) => a.position - b.position);
    fireEvent.click(card().getByRole('button', { name: 'Đưa Gen video 2 lên' }));
    await settle();
    expect(sent('PUT', new RegExp(`/nodes/${concat.id}/clips$`)).map((c) => c.body)).toEqual([{ edge_ids: [videoClip!.id, frameClip!.id] }]);
    expect(card().getAllByTestId('clip')[0]).toHaveTextContent('1. Gen video 2');
    fireEvent.click(card().getByRole('button', { name: 'Đưa Gen video 2 xuống' }));
    await settle();

    fireEvent.click(card().getByRole('radio', { name: 'Chớp trắng' }));
    await settle();
    expect(sent('PATCH', new RegExp(`/nodes/${concat.id}$`)).map((c) => c.body)).toEqual([{ transition: 'flash' }]);
    fireEvent.click(card().getByRole('button', { name: 'Chạy' }));
    await settle();
    const join = server.latest(concat.id);
    expect(join.input.transition).toBe('flash');
    expect(join.input.clips).toEqual([
      { video_key: expect.stringMatching(/output\.mp4$/), cut_seconds: 6 },
      { video_key: expect.stringMatching(/output\.mp4$/), cut_seconds: null },
    ]);

    server.finish(join.id);
    await settle(OUTFIT_POLL_MS);
    await settle();
    expect(card().getByRole('link', { name: 'Tải mp4' })).toHaveAttribute('href', expect.stringMatching(/\?download=1$/));
  });
});

describe('join node with a chosen result', () => {
  it('asks before a clip reorder that clears the chosen join; cancel sends nothing', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    server.cutAndFinish(server.nodeOf('frame', 1), 6);
    server.complete(server.nodeOf('image', 2));
    server.complete(server.nodeOf('video', 2));
    const concat = server.nodeOf('concat');
    concat.transition = 'cut';
    server.accept(server.finish(server.run(concat.id).id).id);
    await mount(p.id);

    fireEvent.click(within(node('Ghép video')).getByRole('button', { name: 'Đưa Gen video 2 lên' }));
    await settle();
    expect(dialog()).toHaveTextContent('Ghép video: bản đã chọn');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Hủy' }));
    await settle();
    expect(sent('PUT', /\/clips$/)).toHaveLength(0);

    fireEvent.click(within(node('Ghép video')).getByRole('button', { name: 'Đưa Gen video 2 lên' }));
    await settle();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Xác nhận' }));
    await settle();
    expect(sent('PUT', /\/clips$/)).toHaveLength(1);
    expect(server.nodeOf('concat').output_job_id).toBeNull();
    expect(screen.getByTestId('reset-notice')).toHaveTextContent('Ghép video: bản đã chọn');
  });
});

describe('graph edits', () => {
  it('adds a work node and an input node from the palette', async () => {
    const p = server.seed('Một bộ', 1);
    await mount(p.id);
    const palette = within(screen.getByRole('toolbar', { name: 'Thêm node' }));
    fireEvent.click(palette.getByRole('button', { name: 'Gen video' }));
    await settle();
    const [created] = sent('POST', new RegExp(`/projects/${p.id}/nodes$`));
    expect(created!.body).toEqual({ type: 'video', x: expect.any(Number), y: expect.any(Number) });
    expect(screen.getByRole('region', { name: 'Gen video 3' })).toBeInTheDocument();
    expect(within(node('Gen video 3')).getByTestId('prompt-preview')).toHaveTextContent('DANCE');

    fireEvent.click(palette.getByRole('button', { name: 'Ảnh outfit' }));
    fireEvent.change(screen.getByLabelText('Ảnh cho node mới'), { target: { files: [new File(['x'], 'red.png', { type: 'image/png' })] } });
    await settle();
    const upload = sent('POST', new RegExp(`/projects/${p.id}/nodes$`))[1]!.body as FormData;
    expect(upload).toBeInstanceOf(FormData);
    expect(upload.get('type')).toBe('outfit');
    expect((upload.get('file') as File).name).toBe('red.png');
    expect(screen.getByRole('region', { name: 'Ảnh outfit 2' })).toBeInTheDocument();
  });

  it('deletes a node only after confirming, listing what it fed', async () => {
    const p = server.seed('Một bộ', 1);
    server.complete(server.nodeOf('image', 1));
    server.complete(server.nodeOf('video', 1));
    const image = server.nodeOf('image', 1);
    await mount(p.id);
    fireEvent.click(screen.getByRole('button', { name: 'Xoá node Gen ảnh 1' }));
    await settle();
    expect(dialog()).toHaveTextContent('Xoá node “Gen ảnh 1”');
    expect(dialog()).toHaveTextContent('Gen video 1: bản đã chọn');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Hủy' }));
    await settle();
    expect(sent('DELETE', /\/nodes\//)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Xoá node Gen ảnh 1' }));
    await settle();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Xác nhận' }));
    await settle();
    expect(sent('DELETE', new RegExp(`/nodes/${image.id}$`))).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Gen ảnh 1' })).toBeNull();
    expect(screen.getByTestId('reset-notice')).toHaveTextContent('Gen video 1: bản đã chọn');
  });

  it('does not offer to delete a node with an open job, and shows the server refusal when the job started after the last load', async () => {
    const p = server.seed('Một bộ', 1);
    server.run(server.nodeOf('image', 1).id);
    await mount(p.id);
    expect(screen.getByRole('button', { name: 'Xoá node Gen ảnh 1' })).toBeDisabled();

    // Gen video 1 gets a job the canvas has not seen yet.
    server.finish(server.latest(server.nodeOf('image', 1).id).id);
    server.accept(server.latest(server.nodeOf('image', 1).id).id);
    await settle(OUTFIT_POLL_MS);
    server.run(server.nodeOf('video', 1).id);
    fireEvent.click(screen.getByRole('button', { name: 'Xoá node Gen video 1' }));
    await settle();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Xác nhận' }));
    await settle();
    expect(screen.getByTestId('action-error')).toHaveTextContent('HTTP 409: Node này đang có job chờ hoặc đang chạy');
    expect(node('Gen video 1')).toBeInTheDocument();
  });
});
