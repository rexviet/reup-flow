import { describe, expect, it } from 'vitest';
import { actionsFor, formatDuration, formatHoursMinutes, STAGE_LABELS, STAGE_TONES, TONE_ICONS } from './format';
import { STAGES } from '../api/types';

describe('formatDuration', () => {
  it('formats m:ss and h:mm:ss', () => {
    expect(formatDuration(12_000)).toBe('0:12');
    expect(formatDuration(95_000)).toBe('1:35');
    expect(formatDuration(3_725_000)).toBe('1:02:05');
  });
  it('returns null when the length is unknown or invalid', () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(undefined)).toBeNull();
    expect(formatDuration(-1)).toBeNull();
    expect(formatDuration(Number.NaN)).toBeNull();
  });
});

describe('stage labels', () => {
  it('tells a queued download apart from one in progress', () => {
    expect(STAGES).toContain('download_queued');
    expect(STAGE_LABELS.download_queued).toBe('Chờ tải');
    expect(STAGE_LABELS.downloading).toBe('Đang tải');
    expect(STAGE_TONES.download_queued).toBe('neutral');
  });
});

describe('stage tones', () => {
  it('every stage has a tone and every tone an icon, so status is never colour-only', () => {
    for (const stage of STAGES) expect(TONE_ICONS[STAGE_TONES[stage]]).toBeTruthy();
  });
});

describe('actionsFor', () => {
  it('offers to go on past a skip only for a skip that can be set aside', () => {
    expect(actionsFor('skipped', 'skipped_ad')).toEqual(['bypass_skip']);
    // A file with no video stream (an image post) has nothing to localize.
    expect(actionsFor('skipped', 'skipped_no_video')).toEqual([]);
    expect(actionsFor('skipped', null)).toEqual([]);
  });

  it('leaves the other stages as they were', () => {
    expect(actionsFor('run_failed', 'failed')).toEqual(['resume', 'rerun']);
    expect(actionsFor('held', null)).toEqual(['localize']);
  });
});

describe('formatHoursMinutes', () => {
  it('shows hours and minutes of a total, past a day too', () => {
    expect(formatHoursMinutes(0)).toBe('00:00');
    expect(formatHoursMinutes(248.9 * 60_000)).toBe('04:08');
    expect(formatHoursMinutes(26 * 3_600_000 + 5 * 60_000)).toBe('26:05');
  });
});
