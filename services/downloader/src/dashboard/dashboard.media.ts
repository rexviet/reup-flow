import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { Readable } from 'node:stream';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { PG_POOL } from '../db/db.module';
import {
  MEDIA_KINDS,
  MEDIA_TOKEN_TTL_MS,
  signMediaToken,
  verifyMediaToken,
  windowedExpiry,
  type BatchMediaKind,
  type GenerationMediaKind,
  type MediaKind,
  type OutfitMediaKind,
  isOutfitMediaKind,
} from './media-token';
import { OUTFIT_CONTENT_TYPES, outfitKeyExt, type OutfitFileExt } from '../outfit/outfit-keys';

const log = new Logger('DashboardMedia');

export const MEDIA_READER = 'DASHBOARD_MEDIA_READER';

export interface MediaObject {
  status: 200 | 206;
  body: Readable;
  contentLength?: number;
  contentRange?: string;
  contentType?: string;
}

/** Thrown when the requested byte range lies outside the object. */
export class RangeNotSatisfiableError extends Error {}

/** Read only. Returns `null` when the object does not exist (or the credential cannot see it). */
export interface MediaReader {
  open(key: string, range?: string): Promise<MediaObject | null>;
}

/**
 * Its own read-only S3 client rather than `Storage`: that class has no read method and
 * always writes under `S3_KEY_PREFIX` (`source/`). It uses the downloader's credential and
 * only the configured bucket; the bucket is never taken from the database or the request.
 */
export class S3MediaReader implements MediaReader {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async open(key: string, range?: string): Promise<MediaObject | null> {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: range }));
      if (!out.Body) return null;
      return {
        status: range !== undefined && out.ContentRange !== undefined ? 206 : 200,
        body: out.Body as Readable,
        contentLength: out.ContentLength,
        contentRange: out.ContentRange,
        contentType: out.ContentType,
      };
    } catch (err) {
      const name = (err as { name?: string }).name;
      const http = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      // MinIO answers 403 for a missing object when the credential has no ListBucket there.
      if (name === 'NoSuchKey' || name === 'NotFound' || http === 404) return null;
      if (name === 'AccessDenied' || http === 403) {
        // Also what a missing policy looks like, so say so instead of a silent 404. Not for a
        // thumbnail: one that is not made yet is the normal case, and a list asks for dozens.
        if (key.startsWith(THUMB_PREFIX)) return null;
        log.warn(`media read denied for key ${key}: the downloader policy may lack s3:GetObject there`);
        return null;
      }
      if (name === 'InvalidRange' || http === 416) throw new RangeNotSatisfiableError();
      throw err;
    }
  }
}

export function createS3MediaReader(env: Env): MediaReader | null {
  if (env.STORAGE_BACKEND !== 's3') return null;
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID as string,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY as string,
    },
    requestHandler: { connectionTimeout: 10_000, requestTimeout: 120_000 },
  });
  return new S3MediaReader(client, env.S3_BUCKET);
}

const THUMB_PREFIX = 'output/thumbs/';
const AWEME_ID = /^\d{1,32}$/;
const SOURCE_KEY = /^source\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
// `<S3_KEY_PREFIX>product-covers/<match uuid>/<upload uuid>/<aweme>.jpg`; the prefix sits under `source/`.
const PRODUCT_COVER_KEY =
  /^source\/(?:[A-Za-z0-9._-]+\/)*product-covers\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/\d{1,32}\.jpg$/;
const noDotSegments = (key: string): boolean => key.split('/').every((s) => s !== '.' && s !== '..');

const MEDIA_CONTENT_TYPES = {
  ...OUTFIT_CONTENT_TYPES,
  srt: 'application/x-subrip; charset=utf-8',
} as const;

export interface ResolvedKey {
  key: string;
  ext: 'srt' | OutfitFileExt;
  /** Shown to the admin next to the link. */
  note?: string;
  /** A `Storage` key (read through the stored-file reader) rather than a bucket key. */
  stored?: true;
}

/**
 * Rebuilds the object key from the database (or, for a thumbnail, from the checked video id)
 * and accepts only the known shapes: `source/...` of this bucket,
 * `output/review/<aweme>/g<gen>/<file>`, the legacy `output/<aweme>.mp4`, and
 * `output/thumbs/<aweme>.jpg`, and a product cover `source/.../product-covers/<match>/<upload>/<aweme>.jpg`
 * named by `product_match_candidates`. A key anywhere else in the bucket is never served, whatever a
 * row says, and a kind this function does not know resolves to nothing.
 */
export async function resolveMediaKey(
  pool: Pool,
  bucket: string,
  awemeId: string,
  generation: number,
  kind: MediaKind,
): Promise<ResolvedKey | null> {
  if (kind === 'source') {
    const { rows } = await pool.query(`SELECT storage_path FROM videos WHERE aweme_id = $1 AND status = 'done'`, [
      awemeId,
    ]);
    const path: unknown = rows[0]?.storage_path;
    if (typeof path !== 'string') return null;
    const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(path);
    if (!match || match[1] !== bucket) return null;
    const key = match[2];
    return SOURCE_KEY.test(key) && noDotSegments(key) ? { key, ext: 'mp4' } : null;
  }
  if (kind === 'thumb') {
    // Written by the review worker from the source video; no row says it exists, so a missing
    // one is a 404 when it is opened.
    return AWEME_ID.test(awemeId) ? { key: `${THUMB_PREFIX}${awemeId}.jpg`, ext: 'jpg' } : null;
  }
  if (kind === 'final' || kind === 'srt' || kind === 'poster') {
    return resolveRenderKey(pool, awemeId, generation, kind);
  }
  if (kind === 'product_cover') {
    // Any match's copy will do: it is the same video's cover.
    const { rows } = await pool.query(
      `SELECT c.cover_key FROM product_match_candidates c JOIN product_matches m ON m.id = c.match_id
        WHERE c.aweme_id = $1 AND c.cover_key IS NOT NULL
        ORDER BY m.created_at DESC LIMIT 1`,
      [awemeId],
    );
    const key: unknown = rows[0]?.cover_key;
    return typeof key === 'string' && PRODUCT_COVER_KEY.test(key) && noDotSegments(key) ? { key, ext: 'jpg' } : null;
  }
  if (kind === 'outfit_job' || kind === 'outfit_upload') {
    return resolveOutfitKey(pool, awemeId, generation, kind);
  }
  const unknown: never = kind;
  log.warn(`refused to resolve unknown media kind ${String(unknown)}`);
  return null;
}

/**
 * An outfit job's output (only once it is `done`) or an input node's uploaded image, both at
 * generation 0. The key must have the outfit shape and lie under the row's own project.
 */
async function resolveOutfitKey(
  pool: Pick<Pool, 'query'>,
  id: string,
  generation: number,
  kind: OutfitMediaKind,
): Promise<ResolvedKey | null> {
  if (generation !== 0) return null;
  const sql =
    kind === 'outfit_job'
      ? `SELECT output_key AS key, project_id FROM outfit_jobs WHERE id = $1 AND state = 'done'`
      : `SELECT upload_key AS key, project_id FROM outfit_nodes WHERE id = $1`;
  const { rows } = await pool.query<{ key: unknown; project_id: unknown }>(sql, [id]);
  const row = rows[0];
  const key = row?.key;
  if (typeof key !== 'string' || !key.startsWith(`outfit/${String(row?.project_id)}/`)) return null;
  const ext = outfitKeyExt(key);
  return ext ? { key, ext, stored: true } : null;
}

/**
 * The rendered final, its SRT or its poster for one generation: a key from
 * `final_renders` only when it lies in that generation's review folder, else the
 * legacy `output/<aweme>.mp4` when that generation's run recorded exactly it.
 * Shared by the media links and by "save to folder", so both only ever hand out
 * the same files. Takes a transaction's client as well as the pool.
 */
export async function resolveRenderKey(
  db: Pick<Pool | PoolClient, 'query'>,
  awemeId: string,
  generation: number,
  kind: Exclude<GenerationMediaKind, 'source'>,
): Promise<ResolvedKey | null> {
  const reviewDir = `output/review/${awemeId}/g${generation}/`;
  const { rows } = await db.query(
    `SELECT final_key, srt_key FROM localization.final_renders
      WHERE aweme_id = $1 AND generation = $2 AND state = 'rendered'`,
    [awemeId, generation],
  );
  const stored: unknown = rows[0]?.[kind === 'srt' ? 'srt_key' : 'final_key'];
  if (typeof stored === 'string') {
    const ok = stored.startsWith(reviewDir) && /^[A-Za-z0-9._-]+$/.test(stored.slice(reviewDir.length));
    if (ok && noDotSegments(stored)) {
      // The poster is the still the review worker stores beside the video, under the same name.
      if (kind === 'poster') return stored.endsWith('.mp4') ? { key: `${stored.slice(0, -4)}.jpg`, ext: 'jpg' } : null;
      return { key: stored, ext: kind === 'srt' ? 'srt' : 'mp4' };
    }
  }
  if (kind === 'final') {
    const legacy = await db.query(
      `SELECT 1 FROM localization.runs WHERE aweme_id = $1 AND generation = $2 AND output_key = $3`,
      [awemeId, generation, `output/${awemeId}.mp4`],
    );
    if (legacy.rows.length > 0) {
      return { key: `output/${awemeId}.mp4`, ext: 'mp4', note: 'Bản cũ, không gắn generation.' };
    }
  }
  return null;
}

export interface MediaLink {
  kind: MediaKind;
  available: boolean;
  url?: string;
  expires_at?: string;
  note?: string;
}

export interface MediaStream {
  object: MediaObject;
  filename: string;
  contentType: string;
  kind: MediaKind;
}

/** A link of `POST media-links/batch`: signed without checking that the file exists. */
export interface BatchMediaLink {
  aweme_id: string;
  kind: MediaKind;
  available: true;
  url: string;
  expires_at: string;
}

/** A link of the outfit tool's `media-links` request. */
export interface OutfitMediaLink {
  kind: OutfitMediaKind;
  id: string;
  available: boolean;
  url?: string;
  expires_at?: string;
}

/** Only a single `bytes=a-b` range is forwarded; anything else is a plain full read. */
export function sanitizeRange(header: unknown): string | undefined {
  return typeof header === 'string' && /^bytes=\d*-\d*$/.test(header) && header !== 'bytes=-' ? header : undefined;
}

@Injectable()
export class DashboardMediaService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(ENV) private readonly env: Env,
    @Inject(MEDIA_READER) private readonly reader: MediaReader | null,
    private readonly clock: () => number,
    /** Reads `Storage` keys on either backend (the outfit tool's files); null leaves those kinds off. */
    private readonly stored: MediaReader | null = null,
  ) {}

  /** The review media are bucket keys, so they need S3; the outfit files work on either backend. */
  private secret(outfit = false): string {
    if ((outfit ? this.stored : this.reader) === null) {
      throw new ServiceUnavailableException('Media cần STORAGE_BACKEND=s3.');
    }
    if (this.env.DASHBOARD_MEDIA_SECRET === undefined) {
      throw new ServiceUnavailableException('Chưa đặt DASHBOARD_MEDIA_SECRET.');
    }
    return this.env.DASHBOARD_MEDIA_SECRET;
  }

  /**
   * Signed links for the outfit tab: job outputs and uploaded images. A job that is not done,
   * or an id that names nothing, comes back `available: false`.
   */
  async outfitLinks(
    requests: ReadonlyArray<{ kind: OutfitMediaKind; id: string }>,
  ): Promise<{ links: OutfitMediaLink[] }> {
    const secret = this.secret(true);
    const expiresAtMs = this.clock() + MEDIA_TOKEN_TTL_MS;
    const links: OutfitMediaLink[] = [];
    for (const r of requests) {
      const base = { kind: r.kind, id: r.id };
      const resolved = await resolveOutfitKey(this.pool, r.id, 0, r.kind);
      if (!resolved) {
        links.push({ ...base, available: false });
        continue;
      }
      const token = signMediaToken(secret, { awemeId: r.id, generation: 0, kind: r.kind, expiresAtMs });
      links.push({
        ...base,
        available: true,
        url: `/api/dashboard/media/${token}`,
        expires_at: new Date(expiresAtMs).toISOString(),
      });
    }
    return { links };
  }

  /** One signed URL per requested kind that exists; the rest come back `available: false`. */
  async links(awemeId: string, generation: number, kinds: readonly GenerationMediaKind[]): Promise<{ links: MediaLink[] }> {
    const secret = this.secret();
    const expiresAtMs = this.clock() + MEDIA_TOKEN_TTL_MS;
    const links: MediaLink[] = [];
    for (const kind of [...new Set(kinds)]) {
      const resolved = await resolveMediaKey(this.pool, this.env.S3_BUCKET, awemeId, generation, kind);
      if (!resolved) {
        links.push({ kind, available: false });
        continue;
      }
      const token = signMediaToken(secret, { awemeId, generation, kind, expiresAtMs });
      links.push({
        kind,
        available: true,
        url: `/api/dashboard/media/${token}`,
        expires_at: new Date(expiresAtMs).toISOString(),
        ...(resolved.note ? { note: resolved.note } : {}),
      });
    }
    return { links };
  }

  /**
   * Thumbnail links for a page of videos in one request. Only signed: whether each file exists is
   * found out when the browser opens it (404, and the page shows a placeholder). The expiry is
   * rounded to a window, so the same video gets the same URL until the window ends.
   */
  batchLinks(awemeIds: readonly string[], kinds: readonly BatchMediaKind[]): { links: BatchMediaLink[] } {
    const secret = this.secret();
    const expiresAtMs = windowedExpiry(this.clock());
    const expires_at = new Date(expiresAtMs).toISOString();
    const links: BatchMediaLink[] = [];
    for (const awemeId of new Set(awemeIds)) {
      for (const kind of new Set(kinds)) {
        const token = signMediaToken(secret, { awemeId, generation: 0, kind, expiresAtMs });
        links.push({ aweme_id: awemeId, kind, available: true, url: `/api/dashboard/media/${token}`, expires_at });
      }
    }
    return { links };
  }

  /** Opens the object a valid token names. The guard has already checked the signature; this re-checks it. */
  async open(token: string, rangeHeader: unknown): Promise<MediaStream> {
    // Either reader will do to read the token; the one its kind needs is checked next.
    const claims = verifyMediaToken(this.secret(this.reader === null), token, this.clock());
    if (!claims) throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    const outfit = isOutfitMediaKind(claims.kind);
    this.secret(outfit);
    const resolved = await resolveMediaKey(
      this.pool,
      this.env.S3_BUCKET,
      claims.awemeId,
      claims.generation,
      claims.kind,
    );
    if (!resolved) throw new NotFoundException('Không có tệp này.');
    let object: MediaObject | null;
    try {
      const reader = (resolved.stored ? this.stored : this.reader) as MediaReader;
      object = await reader.open(resolved.key, sanitizeRange(rangeHeader));
    } catch (err) {
      if (err instanceof RangeNotSatisfiableError) {
        throw new HttpException('Range Not Satisfiable', HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE);
      }
      throw new BadGatewayException('Không đọc được kho media.');
    }
    if (!object) throw new NotFoundException('Không có tệp này.');
    return {
      object,
      filename: outfit
        ? `outfit-${claims.awemeId}.${resolved.ext}`
        : claims.kind === 'thumb' || claims.kind === 'product_cover'
          ? `${claims.awemeId}-${claims.kind === 'thumb' ? 'thumb' : 'cover'}.jpg`
          : `${claims.awemeId}-g${claims.generation}.${resolved.ext}`,
      // From the file kind, never from the object's metadata: uploads set none, and a stored
      // type must not decide what the dashboard's origin serves.
      contentType: MEDIA_CONTENT_TYPES[resolved.ext],
      kind: claims.kind,
    };
  }
}

export { MEDIA_KINDS };
