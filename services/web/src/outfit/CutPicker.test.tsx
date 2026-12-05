import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CutPicker } from './CutPicker';

const props = { url: 'http://api.test/v.mp4', duration: 8, fps: 24, busy: false };

describe('CutPicker', () => {
  it('steps one frame (1/24 s) either way, stays inside the video, and sends the middle of that frame', () => {
    const onSetCut = vi.fn();
    render(<CutPicker {...props} cut={2.75} last={false} onSetCut={onSetCut} />);
    expect(screen.getByTestId('cut-time')).toHaveTextContent('2.75 s · khung 66/191');
    // The cut set now cannot be set again.
    expect(screen.getByRole('button', { name: 'Đặt điểm cắt tại đây' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '1 khung ▶' }));
    expect(screen.getByTestId('cut-time')).toHaveTextContent('2.79 s · khung 67/191');
    fireEvent.click(screen.getByRole('button', { name: 'Đặt điểm cắt tại đây' }));
    expect(onSetCut).toHaveBeenLastCalledWith(67.5 / 24);

    fireEvent.change(screen.getByRole('slider', { name: 'Thời điểm cắt' }), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: '◀ 1 khung' })).toBeDisabled();
    fireEvent.change(screen.getByRole('slider', { name: 'Thời điểm cắt' }), { target: { value: '191' } });
    expect(screen.getByRole('button', { name: '1 khung ▶' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Đặt điểm cắt tại đây' }));
    // Frame 191 (7.958 s to 8 s): its middle is still inside the 8 s video.
    expect(onSetCut).toHaveBeenLastCalledWith(191.5 / 24);
  });

  it('on the last outfit, trims the end and can remove the trim', () => {
    const onSetCut = vi.fn();
    render(<CutPicker {...props} cut={7} last onSetCut={onSetCut} />);
    expect(screen.getByRole('button', { name: 'Cắt bớt đoạn cuối tại đây' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ cắt (giữ cả video)' }));
    expect(onSetCut).toHaveBeenCalledWith(null);
  });

  it('uses the measured frame rate', () => {
    render(<CutPicker {...props} fps={30} cut={null} last={false} onSetCut={vi.fn()} />);
    expect(screen.getByTestId('cut-time')).toHaveTextContent('7.97 s · khung 239/239');
  });

  it('reads a stored cut back as the frame it falls in', () => {
    render(<CutPicker {...props} cut={190.5 / 24} last={false} onSetCut={vi.fn()} />);
    expect(screen.getByTestId('cut-time')).toHaveTextContent('khung 190/191');
    expect(screen.getByRole('button', { name: 'Đặt điểm cắt tại đây' })).toBeDisabled();
  });
});
