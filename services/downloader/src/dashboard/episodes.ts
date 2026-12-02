/**
 * Episode numbers for every video of a collection.
 *
 * A number set by hand on the dashboard wins over everything; a hand-set 0 marks a side
 * story that is not an episode. Douyin numbers a video only inside a 合集 (`mix_episode`). Other collections carry the
 * number, if at all, in the description (`第三集`, `EP03`). A video with neither takes the
 * number after the previous video in publish order, so a series uploaded from episode 1
 * onward numbers itself. A compilation (`1-4合集纯享版`) gets no number of its own and does
 * not advance the count.
 */

export type EpisodeSource = 'manual' | 'douyin' | 'desc' | 'order';

export interface Episode {
  /** Null for a compilation, or a side story marked by hand (`source: 'manual'`). */
  number: number | null;
  source: EpisodeSource | null;
  /** `[first, last]` when the video is a compilation of several episodes. */
  compilation: [number, number] | null;
}

export interface EpisodeInput {
  awemeId: string;
  mixEpisode: number | null;
  /** Set by hand: 0 = not an episode, NULL = number automatically. */
  override: number | null;
  desc: string | null;
  /** ISO time the video was published on Douyin. */
  createTime: string;
}

const DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** `十二` → 12, `二十` → 20, `九十九` → 99; also plain digits. Null past 99 or for anything else. */
export function chineseNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  const ten = text.indexOf('十');
  if (ten === -1) return text.length === 1 && text in DIGITS ? DIGITS[text] : null;
  const head = text.slice(0, ten);
  const tens = head === '' ? 1 : head.length === 1 && head in DIGITS ? DIGITS[head] : null;
  const rest = text.slice(ten + 1);
  const ones = rest === '' ? 0 : rest.length === 1 && rest in DIGITS ? DIGITS[rest] : null;
  return tens === null || ones === null ? null : tens * 10 + ones;
}

const NUM = '(\\d{1,3}|[零〇一二两三四五六七八九十]{1,3})';
const EPISODE_PATTERNS = [new RegExp(`第\\s*${NUM}\\s*[集话話期]`), /\bEP\s*\.?\s*(\d{1,3})(?!\d)/i];
const COMPILATION = /(\d{1,3})\s*[-~～—–到至]\s*(\d{1,3})\s*集?[^#\n]{0,6}(?:合集|纯享|純享)|(?:合集|纯享|純享)[^#\n]{0,6}?(\d{1,3})\s*[-~～—–到至]\s*(\d{1,3})/;

/** What the description says about the episode; `{}` when it says nothing. */
export function parseEpisodeDesc(desc: string | null): { number?: number; compilation?: [number, number] } {
  if (!desc) return {};
  const range = COMPILATION.exec(desc);
  if (range) {
    const first = Number(range[1] ?? range[3]);
    const last = Number(range[2] ?? range[4]);
    if (first > 0 && last > first) return { compilation: [first, last] };
  }
  for (const pattern of EPISODE_PATTERNS) {
    const match = pattern.exec(desc);
    const n = match ? chineseNumber(match[1]) : null;
    if (n !== null && n > 0) return { number: n };
  }
  return {};
}

/** Numbers every video of one collection; the map is keyed by aweme id. */
export function assignEpisodes(videos: readonly EpisodeInput[]): Map<string, Episode> {
  const ordered = [...videos].sort(
    (a, b) => Date.parse(a.createTime) - Date.parse(b.createTime) || a.awemeId.localeCompare(b.awemeId),
  );
  const out = new Map<string, Episode>();
  let last = 0;
  for (const v of ordered) {
    let episode: Episode;
    const parsed = parseEpisodeDesc(v.desc);
    if (v.override !== null) episode = { number: v.override === 0 ? null : v.override, source: 'manual', compilation: null };
    else if (v.mixEpisode !== null) episode = { number: v.mixEpisode, source: 'douyin', compilation: null };
    else if (parsed.compilation) episode = { number: null, source: null, compilation: parsed.compilation };
    else if (parsed.number !== undefined) episode = { number: parsed.number, source: 'desc', compilation: null };
    else episode = { number: last + 1, source: 'order', compilation: null };
    if (episode.number !== null) last = episode.number;
    out.set(v.awemeId, episode);
  }
  return out;
}

/** `Tập 03`, `Tổng hợp 1-4`, `Ngoại truyện`, or null. */
export function episodeLabel(e: Episode | null | undefined, pad = false): string | null {
  if (!e) return null;
  if (e.compilation) return `Tổng hợp ${e.compilation[0]}-${e.compilation[1]}`;
  if (e.number === null) return e.source === 'manual' ? 'Ngoại truyện' : null;
  return `Tập ${pad ? String(e.number).padStart(2, '0') : e.number}`;
}

/** A collection name made safe for a file name on macOS and Windows. */
function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** `Nova - Tập 03 - g2.mp4`: sorts by episode in a folder and says which series it is. */
export function episodeFileName(
  collectionName: string,
  episode: Episode | null,
  awemeId: string,
  generation: number,
  ext: string,
): string {
  const series = safeName(collectionName) || 'Video';
  return `${series} - ${episodeLabel(episode, true) ?? awemeId} - g${generation}.${ext}`;
}

/** A Content-Disposition value that keeps a Unicode file name, with an ASCII fallback for old clients. */
export function attachmentHeader(filename: string, asciiFallback: string): string {
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
