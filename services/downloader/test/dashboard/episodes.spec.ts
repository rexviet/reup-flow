import {
  assignEpisodes,
  attachmentHeader,
  chineseNumber,
  episodeFileName,
  episodeLabel,
  parseEpisodeDesc,
  type EpisodeInput,
} from '../../src/dashboard/episodes';

const at = (day: number): string => new Date(Date.UTC(2026, 9, day)).toISOString();
const v = (awemeId: string, day: number, desc: string | null, mixEpisode: number | null = null): EpisodeInput => ({
  awemeId,
  createTime: at(day),
  desc,
  mixEpisode,
  override: null,
});

describe('chineseNumber', () => {
  it.each([
    ['一', 1],
    ['九', 9],
    ['十', 10],
    ['十二', 12],
    ['二十', 20],
    ['两', 2],
    ['九十九', 99],
    ['07', 7],
  ])('%s → %d', (text, n) => expect(chineseNumber(text)).toBe(n));

  it.each(['百', '十十', '一二', ''])('rejects %s', (text) => expect(chineseNumber(text)).toBeNull());
});

describe('parseEpisodeDesc', () => {
  it('reads 第N集 and EPnn', () => {
    expect(parseEpisodeDesc('《成名的代价》第三集 东北女练习生勇闯韩国女团！')).toEqual({ number: 3 });
    expect(parseEpisodeDesc('《成名的代价》第十集 在这座造星的华丽塔顶')).toEqual({ number: 10 });
    expect(parseEpisodeDesc('EP01｜谁能想兼职第一天撞上消失的前任')).toEqual({ number: 1 });
    expect(parseEpisodeDesc('EP07 | 你怎么在这？！')).toEqual({ number: 7 });
  });

  it('sees a compilation of several episodes', () => {
    expect(parseEpisodeDesc('《成名的代价》1-4合集纯享版 看东北女练习生')).toEqual({ compilation: [1, 4] });
    expect(parseEpisodeDesc('《怦然心动便利店》1-5纯享版合集 来啦来啦')).toEqual({ compilation: [1, 5] });
  });

  it('says nothing when the description has no number', () => {
    expect(parseEpisodeDesc('误入充满恶意的顶级财阀校园 #漂亮的恶意')).toEqual({});
    expect(parseEpisodeDesc('step 3 of the plan')).toEqual({});
    expect(parseEpisodeDesc(null)).toEqual({});
  });
});

describe('assignEpisodes', () => {
  it('prefers Douyin, then the description, then counts on from the previous video', () => {
    const episodes = assignEpisodes([
      v('e6', 21, '《成名的代价》第六集'),
      v('e1', 1, '《成名的代价》第一集'),
      v('c14', 13, '《成名的代价》1-4合集纯享版'),
      v('e7', 28, '《成名的代价》 金字塔的游戏早就写好了输赢'),
      v('e8', 31, '《成名的代价》第八集'),
      v('m2', 5, 'no number here', 2),
    ]);
    expect(Object.fromEntries(episodes)).toEqual({
      e1: { number: 1, source: 'desc', compilation: null },
      m2: { number: 2, source: 'douyin', compilation: null },
      c14: { number: null, source: null, compilation: [1, 4] },
      e6: { number: 6, source: 'desc', compilation: null },
      e7: { number: 7, source: 'order', compilation: null },
      e8: { number: 8, source: 'desc', compilation: null },
    });
  });

  it('lets a number set by hand win, and a side story set by hand take no number nor advance the count', () => {
    const episodes = assignEpisodes([
      v('a', 1, '第一集'),
      { ...v('side', 2, '小剧场', 5), override: 0 },
      v('b', 3, null),
      { ...v('c', 4, '第九集'), override: 3 },
      v('d', 5, null),
    ]);
    expect([...episodes].map(([id, e]) => [id, e.number, e.source])).toEqual([
      ['a', 1, 'desc'],
      ['side', null, 'manual'],
      ['b', 2, 'order'],
      ['c', 3, 'manual'],
      ['d', 4, 'order'],
    ]);
    expect(episodeLabel(episodes.get('side'))).toBe('Ngoại truyện');
  });

  it('numbers a series with no numbers at all in publish order, from 1', () => {
    const episodes = assignEpisodes([v('b', 2, '弱肉强食'), v('a', 1, '误入充满恶意'), v('c', 3, null)]);
    expect([...episodes].map(([id, e]) => [id, e.number, e.source])).toEqual([
      ['a', 1, 'order'],
      ['b', 2, 'order'],
      ['c', 3, 'order'],
    ]);
  });
});

describe('names', () => {
  it('labels an episode or a compilation', () => {
    expect(episodeLabel({ number: 3, source: 'desc', compilation: null })).toBe('Tập 3');
    expect(episodeLabel({ number: 3, source: 'desc', compilation: null }, true)).toBe('Tập 03');
    expect(episodeLabel({ number: null, source: null, compilation: [1, 4] })).toBe('Tổng hợp 1-4');
    expect(episodeLabel(null)).toBeNull();
  });

  it('names a downloaded file by series and episode, safely', () => {
    expect(episodeFileName('Nova', { number: 3, source: 'douyin', compilation: null }, '1', 2, 'mp4')).toBe(
      'Nova - Tập 03 - g2.mp4',
    );
    expect(episodeFileName('A/B: "C"', null, '123', 1, 'srt')).toBe('A B C - 123 - g1.srt');
    expect(episodeFileName('', null, '123', 1, 'mp4')).toBe('Video - 123 - g1.mp4');
  });

  it('keeps a Unicode file name in Content-Disposition with an ASCII fallback', () => {
    expect(attachmentHeader('Nova - Tập 03 - g2.mp4', '1-g2.mp4')).toBe(
      `attachment; filename="1-g2.mp4"; filename*=UTF-8''Nova%20-%20T%E1%BA%ADp%2003%20-%20g2.mp4`,
    );
  });
});
