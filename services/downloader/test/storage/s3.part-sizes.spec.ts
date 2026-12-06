/**
 * Multipart part sizes against a store that enforces Cloudflare R2's rule.
 *
 * AWS S3 and MinIO accept non-trailing parts of different sizes as long as each
 * is at least 5 MiB. R2 does not: every part except the last must have the SAME
 * length, otherwise `CompleteMultipartUpload` fails with
 * `InvalidPart: All non-trailing parts must have the same length.` The double
 * below keeps the uploaded bytes and enforces that rule at Complete, so a put
 * that sends uneven parts fails here the way it fails in production.
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Storage } from '../../src/storage/s3.storage';

const MIB = 1024 * 1024;
const PART = 5 * MIB;

/** An in-memory multipart store with R2's equal-part rule. */
class R2LikeStore {
  private readonly uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  readonly objects = new Map<string, Buffer>();
  readonly aborted: string[] = [];
  private nextId = 1;

  readonly client = {
    send: async (command: unknown): Promise<unknown> => {
      if (command instanceof CreateMultipartUploadCommand) {
        const id = `upload-${this.nextId++}`;
        this.uploads.set(id, { key: command.input.Key!, parts: new Map() });
        return { UploadId: id };
      }
      if (command instanceof UploadPartCommand) {
        const upload = this.uploads.get(command.input.UploadId!);
        if (!upload) throw Object.assign(new Error('no such upload'), { name: 'NoSuchUpload' });
        const body = command.input.Body as Buffer;
        upload.parts.set(command.input.PartNumber!, Buffer.from(body));
        return { ETag: `"etag-${command.input.PartNumber}"` };
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        const upload = this.uploads.get(command.input.UploadId!);
        if (!upload) throw Object.assign(new Error('no such upload'), { name: 'NoSuchUpload' });
        const listed = command.input.MultipartUpload?.Parts ?? [];
        const bodies = listed.map((p) => {
          const body = upload.parts.get(p.PartNumber!);
          if (!body) throw Object.assign(new Error(`part ${p.PartNumber} missing`), { name: 'InvalidPart' });
          return body;
        });
        const nonTrailing = bodies.slice(0, -1);
        if (nonTrailing.some((b) => b.length !== nonTrailing[0]!.length)) {
          throw Object.assign(new Error('All non-trailing parts must have the same length.'), {
            name: 'InvalidPart',
          });
        }
        if (bodies.length > 0 && bodies[bodies.length - 1]!.length > (nonTrailing[0]?.length ?? Infinity)) {
          throw Object.assign(new Error('The trailing part must not be larger than the others.'), {
            name: 'InvalidPart',
          });
        }
        this.objects.set(upload.key, Buffer.concat(bodies));
        this.uploads.delete(command.input.UploadId!);
        return {};
      }
      if (command instanceof AbortMultipartUploadCommand) {
        this.aborted.push(command.input.UploadId!);
        this.uploads.delete(command.input.UploadId!);
        return {};
      }
      throw new Error(`unexpected command ${(command as object).constructor.name}`);
    },
  };

  /** Part lengths of every upload that reached the store, in part order. */
  partLengths(uploadId: string): number[] {
    const upload = this.uploads.get(uploadId);
    return upload ? [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, b]) => b.length) : [];
  }
}

/** Random bytes, so a misordered or duplicated slice cannot compare equal. */
function payload(length: number): Buffer {
  return randomBytes(length);
}

function chunked(data: Buffer, chunkSize: number): Readable {
  const chunks: Buffer[] = [];
  for (let i = 0; i < data.length; i += chunkSize) chunks.push(data.subarray(i, i + chunkSize));
  return Readable.from(chunks);
}

describe('S3Storage.put part sizes (R2 rule)', () => {
  let store: R2LikeStore;
  let storage: S3Storage;
  const sentParts: number[] = [];

  beforeEach(() => {
    store = new R2LikeStore();
    sentParts.length = 0;
    const send = store.client.send;
    const client = {
      send: async (command: unknown) => {
        if (command instanceof UploadPartCommand) sentParts.push((command.input.Body as Buffer).length);
        return send(command);
      },
    };
    storage = new S3Storage(client as unknown as S3Client, {
      bucket: 'reup-media',
      keyPrefix: 'source/',
      staleUploadMs: 86_400_000,
      partSizeBytes: PART,
    });
  });

  it('sends every non-trailing part at exactly the part size when chunks do not divide it', async () => {
    // 3 MiB chunks against 5 MiB parts: the old loop flushed whatever was
    // pending once it crossed 5 MiB, i.e. 6 MiB, 6 MiB, ... -- and R2 refused.
    const data = payload(23 * MIB + 12345);

    const result = await storage.put('a/b.mp4', chunked(data, 3 * MIB), data.length);

    expect(result.bytes).toBe(data.length);
    expect(sentParts.slice(0, -1).every((n) => n === PART)).toBe(true);
    expect(sentParts[sentParts.length - 1]).toBeLessThanOrEqual(PART);
    expect(sentParts.reduce((a, b) => a + b, 0)).toBe(data.length);
    expect(store.objects.get('source/a/b.mp4')!.equals(data)).toBe(true);
  });

  it('splits one chunk larger than several parts into equal parts', async () => {
    const data = payload(17 * MIB + 1);

    await storage.put('a/c.mp4', Readable.from([data]), data.length);

    expect(sentParts).toEqual([PART, PART, PART, 2 * MIB + 1]);
    expect(store.objects.get('source/a/c.mp4')!.equals(data)).toBe(true);
  });

  it('handles a body that is an exact multiple of the part size without an empty trailing part', async () => {
    const data = payload(2 * PART);

    await storage.put('a/d.mp4', chunked(data, 7 * MIB), data.length);

    expect(sentParts).toEqual([PART, PART]);
    expect(store.objects.get('source/a/d.mp4')!.equals(data)).toBe(true);
  });

  it('still sends one empty part for an empty body', async () => {
    const result = await storage.put('a/e.mp4', Readable.from([]), 0);

    expect(result.bytes).toBe(0);
    expect(sentParts).toEqual([0]);
    expect(store.objects.get('source/a/e.mp4')!.length).toBe(0);
  });

  it('aborts and commits nothing when the advertised size is wrong', async () => {
    const data = payload(11 * MIB);

    await expect(storage.put('a/f.mp4', chunked(data, 3 * MIB), data.length + 1)).rejects.toThrow(
      /advertised/,
    );

    expect(store.objects.has('source/a/f.mp4')).toBe(false);
    expect(store.aborted).toHaveLength(1);
  });

  it('the double itself refuses uneven non-trailing parts, as R2 does', async () => {
    const { client } = store;
    const { UploadId } = (await client.send(
      new CreateMultipartUploadCommand({ Bucket: 'b', Key: 'k' }),
    )) as { UploadId: string };
    for (const [n, len] of [
      [1, 6 * MIB],
      [2, 5 * MIB],
      [3, 1],
    ] as const) {
      await client.send(
        new UploadPartCommand({ Bucket: 'b', Key: 'k', UploadId, PartNumber: n, Body: Buffer.alloc(len) }),
      );
    }
    expect(store.partLengths(UploadId)).toEqual([6 * MIB, 5 * MIB, 1]);
    await expect(
      client.send(
        new CompleteMultipartUploadCommand({
          Bucket: 'b',
          Key: 'k',
          UploadId,
          MultipartUpload: { Parts: [1, 2, 3].map((n) => ({ PartNumber: n, ETag: `"etag-${n}"` })) },
        }),
      ),
    ).rejects.toThrow('All non-trailing parts must have the same length.');
  });
});
