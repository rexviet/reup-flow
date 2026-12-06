import {
  createCollectionSchema,
  saveSubdirSchema,
  updateCollectionSchema,
} from '../../src/collections/collections.schemas';

const ok = (v: unknown) => createCollectionSchema.safeParse({ name: 'Phim', ...(v as object) });

describe('collection setting validation', () => {
  describe('colours', () => {
    it('stores an upper-case colour in lower case, as the edit-spec HexColor requires', () => {
      const parsed = createCollectionSchema.parse({ name: 'A', caption_text_color: '#FFFF00', cover_color: '#AbCdEf' });
      expect(parsed.caption_text_color).toBe('#ffff00');
      expect(parsed.cover_color).toBe('#abcdef');
    });

    it.each(['ffff00', '#fff', '#ffff000', '#gggggg', ' #ffff00', '#ffff00\n', 'red'])('rejects %j', (color) => {
      expect(ok({ caption_text_color: color }).success).toBe(false);
      expect(ok({ cover_color: color }).success).toBe(false);
    });
  });

  describe('bgm_volume_pct', () => {
    it.each([10, 50, 100, 200, null])('accepts %p', (v) => {
      expect(ok({ bgm_volume_pct: v }).success).toBe(true);
    });
    it.each([9, 201, 0, 55.5, Number.NaN, '100'])('rejects %p', (v) => {
      expect(ok({ bgm_volume_pct: v }).success).toBe(false);
    });
  });

  describe('original_voice_pct', () => {
    it.each([0, 25, 100, null])('accepts %p', (v) => {
      expect(ok({ original_voice_pct: v }).success).toBe(true);
    });
    it.each([-1, 101, 12.5, '25'])('rejects %p', (v) => {
      expect(ok({ original_voice_pct: v }).success).toBe(false);
    });
  });

  describe('render_speed_pct', () => {
    it.each([50, 100, 150, 300, null])('accepts %p', (v) => {
      expect(ok({ render_speed_pct: v }).success).toBe(true);
    });
    it.each([49, 301, 0, 150.5, '150'])('rejects %p', (v) => {
      expect(ok({ render_speed_pct: v }).success).toBe(false);
    });
  });

  it('no longer takes the dB offset the volume replaced', () => {
    expect(ok({ bgm_offset_db: -6 }).success).toBe(false);
  });

  describe('cover_opacity_pct', () => {
    it.each([0, 1, 55, 100])('accepts %p', (v) => {
      expect(ok({ cover_opacity_pct: v }).success).toBe(true);
    });
    it.each([-1, 101, 0.5, 55.5, '50'])('rejects %p', (v) => {
      expect(ok({ cover_opacity_pct: v }).success).toBe(false);
    });
  });

  describe.each([
    ['cover_offset_pct', [-50, -1, 0, 3, 50], [-51, 51, 1.5, '3']],
    ['cover_width_pct', [20, 60, 100], [19, 101, 0, 60.5, '80']],
    ['cover_height_pct', [3, 12, 50], [2, 51, 0, 12.5, '12']],
  ] as const)('%s', (key, good, bad) => {
    it.each([...good, null])('accepts %p', (v) => {
      expect(ok({ [key]: v }).success).toBe(true);
      expect(updateCollectionSchema.safeParse({ [key]: v }).success).toBe(true);
    });
    it.each([...bad])('rejects %p', (v) => {
      expect(ok({ [key]: v }).success).toBe(false);
      expect(updateCollectionSchema.safeParse({ [key]: v }).success).toBe(false);
    });
  });

  describe('save_subdir', () => {
    it.each(['Phim', 'Phim/成名的代价', 'a/b/c', '.hidden', 'a..b', 'x'.repeat(512), '字'.repeat(512)])(
      'accepts %j',
      (v) => {
        expect(saveSubdirSchema.safeParse(v).success).toBe(true);
      },
    );
    it.each([
      ['empty', ''],
      ['absolute', '/Users/me/Movies'],
      ['trailing slash', 'Phim/'],
      ['empty segment', 'a//b'],
      ['dot segment', 'a/./b'],
      ['lone dot', '.'],
      ['parent segment', '../escape'],
      ['parent in the middle', 'a/../../b'],
      ['NUL', 'a\u0000b'],
      ['line break', 'a\nb'],
      ['too long', 'x'.repeat(513)],
      ['too many characters, counted as code points', '😀'.repeat(513)],
      ['a lone surrogate', 'Phim/\ud800'],
    ])('rejects %s', (_label, v) => {
      expect(saveSubdirSchema.safeParse(v).success).toBe(false);
    });
  });

  describe('create', () => {
    it('needs a name and takes an optional channel', () => {
      expect(createCollectionSchema.safeParse({}).success).toBe(false);
      expect(createCollectionSchema.safeParse({ name: '   ' }).success).toBe(false);
      expect(createCollectionSchema.safeParse({ name: 'x'.repeat(201) }).success).toBe(false);
      expect(createCollectionSchema.safeParse({ name: 'Phim \udc00' }).success).toBe(false);
      expect(createCollectionSchema.parse({ name: '  Phim hay ', sec_user_id: 'MS4w' })).toEqual({
        name: 'Phim hay',
        sec_user_id: 'MS4w',
      });
    });

    it('rejects unknown keys, kind and id included', () => {
      expect(ok({ kind: 'mix' }).success).toBe(false);
      expect(ok({ id: '00000000-0000-0000-0000-000000000000' }).success).toBe(false);
    });
  });

  describe('update', () => {
    it('takes null for a setting, which means back to the shared default', () => {
      expect(updateCollectionSchema.parse({ caption_text_color: null, save_subdir: null })).toEqual({
        caption_text_color: null,
        save_subdir: null,
      });
    });

    it('refuses an empty patch, a null name and unknown keys', () => {
      expect(updateCollectionSchema.safeParse({}).success).toBe(false);
      expect(updateCollectionSchema.safeParse({ name: null }).success).toBe(false);
      expect(updateCollectionSchema.safeParse({ sec_user_id: 'x' }).success).toBe(false);
    });

    it('applies the same value rules as create', () => {
      expect(updateCollectionSchema.parse({ cover_color: '#00FF00' })).toEqual({ cover_color: '#00ff00' });
      expect(updateCollectionSchema.safeParse({ save_subdir: '../x' }).success).toBe(false);
      expect(updateCollectionSchema.safeParse({ bgm_volume_pct: 5 }).success).toBe(false);
    });
  });
});
