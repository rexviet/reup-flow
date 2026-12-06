import { fireEvent, render, screen, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as client from '../api/client';
import { CollectionsPanel } from './CollectionsPanel';
import { collection, COLLECTION_ID } from './test-fixtures';

vi.mock('../api/client');

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** What the API client throws for a 400: each zod issue as `<field>: <message>`. */
function badRequest(...messages: string[]): Error {
  return Object.assign(new Error(messages.join('; ')), { status: 400, messages });
}

const mix = collection({
  name: 'Phim A',
  kind: 'mix',
  video_count: 10,
  caption_text_color: '#ffff00',
  save_subdir: 'phim/a',
});

/** A 720×1280 review project whose source subtitles sit at y=1000, 120 px tall. */
const preview = {
  aweme_id: '7677937301649142961',
  generation: 1,
  width: 720,
  height: 1280,
  source_region: { x: 10, y: 1000, w: 700, h: 120 },
  sample_ms: 2000,
  source_url: '/api/dashboard/media/tok',
};

beforeEach(() => {
  vi.mocked(client.getGlossary).mockResolvedValue({ items: [] });
  vi.mocked(client.getCoverPreview).mockResolvedValue(preview);
  vi.mocked(client.updateCollection).mockResolvedValue(mix);
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('CollectionsPanel list', () => {
  it('shows name, kind, video count and save folder of each collection', () => {
    const manual = collection({ id: 'c-2', name: 'Tự gom', kind: 'manual', channel: null, video_count: 0 });
    render(<CollectionsPanel collections={[mix, manual]} onChanged={() => {}} />);
    const [first, second] = screen.getAllByTestId('collection-row');
    expect(first).toHaveTextContent('Phim A');
    expect(first).toHaveTextContent('合集');
    expect(first).toHaveTextContent('10 video');
    expect(first).toHaveTextContent('phim/a');
    expect(second).toHaveTextContent('Tạo tay');
    expect(second).toHaveTextContent('Chưa đặt thư mục');
  });

  it('a click on a row asks for that collection\'s videos', async () => {
    const onOpen = vi.fn();
    render(<CollectionsPanel collections={[mix]} onChanged={() => {}} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole('button', { name: 'Xem video của Phim A' }));
    expect(onOpen).toHaveBeenCalledWith(mix.id);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('creates a collection by name', async () => {
    const onChanged = vi.fn();
    vi.mocked(client.createCollection).mockResolvedValue(collection({ id: 'c-new', name: 'Mới' }));
    render(<CollectionsPanel collections={[]} onChanged={onChanged} />);
    await userEvent.type(screen.getByLabelText('Tên collection mới'), '  Mới ');
    await userEvent.click(screen.getByRole('button', { name: 'Tạo collection' }));
    await flush();
    expect(client.createCollection).toHaveBeenCalledWith({ name: 'Mới' });
    expect(onChanged).toHaveBeenCalled();
  });
});

describe('CollectionsPanel delete', () => {
  const empty = collection({ id: 'c-empty', name: 'Trống', kind: 'manual', channel: null, video_count: 0 });

  it('offers delete only on a collection with no video', () => {
    render(<CollectionsPanel collections={[mix, empty]} onChanged={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Xoá Phim A' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Xoá Trống' })).toBeInTheDocument();
  });

  it('deletes after the admin confirms, then refreshes and reports it', async () => {
    const onChanged = vi.fn();
    const onDeleted = vi.fn();
    vi.mocked(client.deleteCollection).mockResolvedValue();
    render(<CollectionsPanel collections={[empty]} onChanged={onChanged} onDeleted={onDeleted} />);
    await userEvent.click(screen.getByRole('button', { name: 'Xoá Trống' }));
    const confirm = screen.getByRole('alertdialog');
    expect(confirm).toHaveTextContent('Xoá collection «Trống»?');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Xác nhận' }));
    await flush();
    expect(client.deleteCollection).toHaveBeenCalledWith('c-empty');
    expect(onDeleted).toHaveBeenCalledWith('c-empty');
    expect(onChanged).toHaveBeenCalled();
  });

  it('sends nothing when the admin cancels', async () => {
    render(<CollectionsPanel collections={[empty]} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Xoá Trống' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Hủy' }));
    await flush();
    expect(client.deleteCollection).not.toHaveBeenCalled();
  });

  it('shows why the server refused', async () => {
    const onChanged = vi.fn();
    vi.mocked(client.deleteCollection).mockRejectedValue(new Error('Còn 1 job tải về collection này và có thể chạy lại.'));
    render(<CollectionsPanel collections={[empty]} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: 'Xoá Trống' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Xác nhận' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Không xoá được «Trống»: Còn 1 job');
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe('CollectionsPanel settings', () => {
  async function openEditor() {
    render(<CollectionsPanel collections={[mix]} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sửa Phim A' }));
    await flush();
  }

  it('an emptied colour is sent as null (the shared default); the slider sends a whole percentage', async () => {
    await openEditor();
    expect(screen.getByTestId('swatch-caption_text_color')).toHaveStyle({ backgroundColor: '#ffff00' });
    await userEvent.clear(screen.getByLabelText('Màu chữ'));
    await userEvent.click(screen.getByLabelText('Dùng độ mờ chung'));
    fireEvent.change(screen.getByLabelText('Độ mờ hộp nền'), { target: { value: '40' } });
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    // Only what changed, so an edit made elsewhere since the form opened is not reverted.
    expect(client.updateCollection).toHaveBeenCalledWith(COLLECTION_ID, {
      caption_text_color: null,
      cover_opacity_pct: 40,
    });
  });

  it('the two volume sliders start at their defaults and send whole percentages', async () => {
    await openEditor();
    const music = screen.getByLabelText('Âm lượng nhạc nền (%)');
    const voice = screen.getByLabelText('Âm lượng giọng gốc (%)');
    expect(music).toBeDisabled();
    expect(voice).toBeDisabled();
    expect(screen.getByTestId('bgm_volume_pct-value')).toHaveTextContent('mặc định');
    expect(screen.getByText('100% = mức tự cân hiện tại; thấp hơn thì nhạc nhỏ đi')).toBeInTheDocument();
    expect(screen.getByText(/100% = to bằng giọng Việt, 25% = nhỏ hơn khoảng 12 dB/)).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Âm lượng nhạc nền (%): dùng mức mặc định'));
    await userEvent.click(screen.getByLabelText('Âm lượng giọng gốc (%): dùng mức mặc định'));
    expect(music).toHaveValue('100');
    expect(voice).toHaveValue('25');
    fireEvent.change(music, { target: { value: '60' } });
    fireEvent.change(voice, { target: { value: '0' } });
    expect(screen.getByTestId('bgm_volume_pct-value')).toHaveTextContent('60%');
    expect(screen.getByTestId('original_voice_pct-value')).toHaveTextContent('0%');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).toHaveBeenCalledWith(COLLECTION_ID, {
      bgm_volume_pct: 60,
      original_voice_pct: 0,
    });
  });

  it('ticking the default checkbox again sends null for a set volume', async () => {
    render(<CollectionsPanel collections={[{ ...mix, bgm_volume_pct: 150 }]} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sửa Phim A' }));
    await flush();
    expect(screen.getByLabelText('Âm lượng nhạc nền (%)')).toHaveValue('150');
    await userEvent.click(screen.getByLabelText('Âm lượng nhạc nền (%): dùng mức mặc định'));
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).toHaveBeenCalledWith(COLLECTION_ID, { bgm_volume_pct: null });
  });

  it('sends nothing when nothing changed', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Không có thay đổi.');
  });

  it('shows the save folder under the Mac root prefix', async () => {
    await openEditor();
    expect(screen.getByTestId('save-root-prefix')).toHaveTextContent('Thư mục gốc trên Mac/');
    expect(screen.getByLabelText('Thư mục lưu')).toHaveValue('phim/a');
  });

  it('a colour that is not #rrggbb is caught beside its field before anything is sent', async () => {
    await openEditor();
    await userEvent.clear(screen.getByLabelText('Màu hộp nền'));
    await userEvent.type(screen.getByLabelText('Màu hộp nền'), 'vàng');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    expect(client.updateCollection).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Màu hộp nền')).toHaveAccessibleDescription(/#rrggbb/);
  });

  it('a validation error from the server appears beside the field it names', async () => {
    vi.mocked(client.updateCollection).mockRejectedValue(badRequest('save_subdir: must be a relative path whose every segment is a name'));
    await openEditor();
    await userEvent.clear(screen.getByLabelText('Thư mục lưu'));
    await userEvent.type(screen.getByLabelText('Thư mục lưu'), '/abs');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(screen.getByLabelText('Thư mục lưu')).toHaveAccessibleDescription(/relative path/);
    expect(screen.getByLabelText('Màu chữ')).not.toHaveAccessibleDescription(/relative path/);
  });

  it('opens in a dialog named after the collection, which the close button and Escape both close', async () => {
    await openEditor();
    expect(screen.getByRole('dialog', { name: 'Sửa «Phim A»' })).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Đóng' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Sửa Phim A' }));
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a click on the backdrop closes the dialog; a click inside it does not', async () => {
    await openEditor();
    await userEvent.click(screen.getByLabelText('Tên collection'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('sends the cover geometry as whole numbers, and an emptied one as null (automatic)', async () => {
    vi.mocked(client.updateCollection).mockResolvedValue(mix);
    render(<CollectionsPanel collections={[{ ...mix, cover_width_pct: 80 }]} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sửa Phim A' }));
    await flush();
    expect(screen.getByLabelText('Chiều rộng hộp nền (%)')).toHaveValue(80);
    await userEvent.clear(screen.getByLabelText('Chiều rộng hộp nền (%)'));
    await userEvent.type(screen.getByLabelText('Dời hộp nền theo chiều dọc (%)'), '-3');
    await userEvent.type(screen.getByLabelText('Chiều cao hộp nền (%)'), '12');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).toHaveBeenCalledWith(COLLECTION_ID, {
      cover_offset_pct: -3,
      cover_width_pct: null,
      cover_height_pct: 12,
    });
  });

  it('sends the render speed as a whole number, and an emptied one as null (unchanged speed)', async () => {
    vi.mocked(client.updateCollection).mockResolvedValue(mix);
    render(<CollectionsPanel collections={[{ ...mix, render_speed_pct: 120 }]} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sửa Phim A' }));
    await flush();
    const field = screen.getByLabelText('Tốc độ render (%)');
    expect(field).toHaveValue(120);
    expect(screen.getByText(/100 = giữ nguyên; 150 = nhanh gấp 1,5 lần/)).toBeInTheDocument();
    await userEvent.clear(field);
    await userEvent.type(field, '150');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).toHaveBeenLastCalledWith(COLLECTION_ID, { render_speed_pct: 150 });
    await userEvent.clear(field);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    await flush();
    expect(client.updateCollection).toHaveBeenLastCalledWith(COLLECTION_ID, { render_speed_pct: null });
  });

  it.each([
    ['Tốc độ render (%)', '301', /từ 50 đến 300/],
    ['Tốc độ render (%)', '49', /từ 50 đến 300/],
    ['Tốc độ render (%)', '150.5', /từ 50 đến 300/],
    ['Dời hộp nền theo chiều dọc (%)', '51', /từ −50 đến 50/],
    ['Chiều rộng hộp nền (%)', '19', /từ 20 đến 100/],
    ['Chiều cao hộp nền (%)', '12.5', /từ 3 đến 50/],
  ])('%s out of range (%s) is caught beside the field before anything is sent', async (label, value, message) => {
    await openEditor();
    await userEvent.type(screen.getByLabelText(label), value);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu setting' }));
    expect(client.updateCollection).not.toHaveBeenCalled();
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(message);
  });

  it('previews the box on a frame of a collection video, following the values as they are typed', async () => {
    await openEditor();
    expect(client.getCoverPreview).toHaveBeenCalledWith(COLLECTION_ID);
    const video = screen.getByLabelText('Khung hình xem trước');
    expect(video).toHaveAttribute('src', '/api/dashboard/media/tok');
    expect((video as HTMLVideoElement).muted).toBe(true);
    const box = screen.getByTestId('cover-preview-box');
    // Automatic: the source band, 60 % wide, in the worker's default colour.
    expect(box.style.top).toBe('78.125%');
    expect(box.style.height).toBe('9.375%');
    expect(box.style.width).toBe('60%');
    expect(box.style.left).toBe('20%');
    expect(box).toHaveStyle({ backgroundColor: '#101010', opacity: '0.92' });

    await userEvent.type(screen.getByLabelText('Dời hộp nền theo chiều dọc (%)'), '3');
    await userEvent.type(screen.getByLabelText('Chiều rộng hộp nền (%)'), '100');
    await userEvent.clear(screen.getByLabelText('Màu hộp nền'));
    await userEvent.type(screen.getByLabelText('Màu hộp nền'), '#FF0000');
    await userEvent.click(screen.getByLabelText('Dùng độ mờ chung'));
    fireEvent.change(screen.getByLabelText('Độ mờ hộp nền'), { target: { value: '50' } });
    expect(box.style.top).toBe(`${(1038 / 1280) * 100}%`);
    expect(box.style.width).toBe('100%');
    expect(box.style.left).toBe('0%');
    expect(box).toHaveStyle({ backgroundColor: '#ff0000', opacity: '0.5' });
    expect(client.updateCollection).not.toHaveBeenCalled();
  });

  it('says so when no video of the collection has a review project to preview', async () => {
    vi.mocked(client.getCoverPreview).mockRejectedValue(Object.assign(new Error('Bộ sưu tập chưa có video'), { status: 404 }));
    await openEditor();
    expect(screen.getByTestId('cover-preview-missing')).toHaveTextContent('Chưa có video nào của collection có project review để xem trước.');
    expect(screen.queryByTestId('cover-preview-box')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Chiều cao hộp nền (%)')).toBeInTheDocument();
  });

  it('has a Glossary tab', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('tab', { name: 'Glossary' }));
    await flush();
    expect(client.getGlossary).toHaveBeenCalledWith(COLLECTION_ID);
    expect(within(screen.getByRole('tabpanel')).getByLabelText('Lọc thuật ngữ')).toBeInTheDocument();
  });

  it('has a Watermark tab that lists the collection\'s images and cuts new ones', async () => {
    vi.mocked(client.listWatermarks).mockResolvedValue({ items: [] });
    await openEditor();
    await userEvent.click(screen.getByRole('tab', { name: 'Watermark' }));
    await flush();
    expect(client.listWatermarks).toHaveBeenCalledWith(COLLECTION_ID);
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getByLabelText('Video để cắt ảnh watermark')).toBeInTheDocument();
    expect(panel.getByText('Ảnh mẫu (0/10)')).toBeInTheDocument();
  });
});
