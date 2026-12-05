import { describe, expect, it } from 'vitest';
import { actionsFor, CONFIRMED_ACTIONS, formatDuration, formatHoursMinutes, STAGE_TONES, TONE_ICONS } from './format';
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

  it('offers deleting only a video waiting to run, and asks first', () => {
    expect(actionsFor('queued', null)).toEqual(['rerun', 'delete']);
    expect(actionsFor('run_failed', 'failed')).not.toContain('delete');
    expect(CONFIRMED_ACTIONS).toContain('delete');
  });
});

describe('formatHoursMinutes', () => {
  it('shows hours and minutes of a total, past a day too', () => {
    expect(formatHoursMinutes(0)).toBe('00:00');
    expect(formatHoursMinutes(248.9 * 60_000)).toBe('04:08');
    expect(formatHoursMinutes(26 * 3_600_000 + 5 * 60_000)).toBe('26:05');
  });
});
