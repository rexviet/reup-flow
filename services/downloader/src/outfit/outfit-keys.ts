/**
 * Where the outfit tool keeps its files, as `Storage` keys (the S3 backend adds its
 * `S3_KEY_PREFIX`). Everything of a project sits under `outfit/<project>/`.
 */

/** Image and video file types the tool stores, told apart by their first bytes. */
export const OUTFIT_FILE_EXTS = ['jpg', 'png', 'webp', 'mp4'] as const;
export type OutfitFileExt = (typeof OUTFIT_FILE_EXTS)[number];
export type OutfitImageExt = Exclude<OutfitFileExt, 'mp4'>;

export const OUTFIT_CONTENT_TYPES: Record<OutfitFileExt, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** An input node's image, named after the node. */
export const uploadKey = (projectId: string, nodeId: string, ext: OutfitImageExt): string =>
  `outfit/${projectId}/uploads/${nodeId}.${ext}`;

/**
 * Under a fresh id for each result call, like the product covers: a late call from a worker
 * whose lease ran out writes and removes only its own file, never the accepted output.
 */
export const outputKey = (projectId: string, jobId: string, upload: string, ext: OutfitFileExt): string =>
  `outfit/${projectId}/${jobId}/${upload}/output.${ext}`;

/** The two shapes above, and nothing else: a row can never point a link elsewhere in storage. */
const OUTFIT_KEY = new RegExp(
  `^outfit/${UUID}/(?:uploads/${UUID}|${UUID}/${UUID}/output)\\.(${OUTFIT_FILE_EXTS.join('|')})$`,
);

/** The file type of a well-formed outfit key, or null for any other key. */
export function outfitKeyExt(key: string): OutfitFileExt | null {
  const m = OUTFIT_KEY.exec(key);
  return m ? (m[1] as OutfitFileExt) : null;
}

/** The project's id from one of its keys; used to scope a key to its project. */
export const keyProject = (key: string): string | null => /^outfit\/([0-9a-f-]{36})\//.exec(key)?.[1] ?? null;

/** jpg, png or webp from the first bytes; null for anything else. */
export function sniffImage(head: Buffer): OutfitImageExt | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'png';
  }
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') {
    return 'webp';
  }
  return null;
}

/** An ISO BMFF (mp4) file starts with an `ftyp` box. */
export const sniffMp4 = (head: Buffer): boolean => head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp';
