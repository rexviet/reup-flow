/**
 * The outfit routes through a real Nest pipeline: the real `ApiKeyGuard`, the production
 * body limits (`configureApp`), real multer, a per-run Postgres schema, the real
 * `LocalDiskStorage` over a temp directory and the real local-disk reader behind the signed
 * media route. Nothing in the request path is a double.
 */
import { INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { MulterModule } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import request from 'supertest';
import { ApiKeyGuard } from '../../src/auth/api-key.guard';
import { configureApp } from '../../src/bootstrap';
import { ConfigModule, ENV } from '../../src/config/config.module';
import type { Env } from '../../src/config/env';
import { DashboardMediaService, MEDIA_READER, type MediaReader } from '../../src/dashboard/dashboard.media';
import { DashboardMediaController } from '../../src/dashboard/dashboard.media.controller';
import { createStoredFileReader, STORED_FILE_READER } from '../../src/dashboard/stored-file-reader';
import { DB, PG_POOL } from '../../src/db/db.module';
import { OutfitController } from '../../src/outfit/outfit.controller';
import { OutfitInternalController } from '../../src/outfit/outfit.internal.controller';
import { outfitMulterOptions } from '../../src/outfit/outfit.module';
import { OutfitService } from '../../src/outfit/outfit.service';
import { LocalDiskStorage } from '../../src/storage/local-disk.storage';
import { STORAGE } from '../../src/storage/storage.module';
import { applyForwardMigration, createEmptySchema, createTestPool, dropSchema, testDb, truncateAll } from '../support/db';
import { fixedEnv } from '../support/fixed-env';

export const API_KEY = 'outfit-e2e-api-key-not-real';
export const SIGNING_KEY = 'o'.repeat(40);

export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
export const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 body')]);
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 7)]);

export interface Harness {
  app: INestApplication;
  pool: Pool;
  dataDir: string;
  /** Multer's temp directory; every request must leave it empty. */
  uploadDir: string;
  http: () => ReturnType<typeof request>;
  /** Restarts the app with other settings, for one test. */
  reboot: (env: Partial<Env>) => Promise<void>;
}

export function outfitHarness(schemaName: string, envOverrides: Partial<Env> = {}) {
  const h = {} as Harness;
  let db: ReturnType<typeof testDb>;

  async function boot(env: Partial<Env>): Promise<INestApplication> {
    const fullEnv = fixedEnv({
      API_KEY,
      DASHBOARD_MEDIA_SECRET: SIGNING_KEY,
      STORAGE_BACKEND: 'local',
      DATA_DIR: h.dataDir,
      ...envOverrides,
      ...env,
    });
    @Module({
      imports: [
        ConfigModule.withEnv(fullEnv),
        // The production options, with multer's temp directory per test so it can be checked empty.
        MulterModule.registerAsync({
          inject: [ENV],
          useFactory: (e: Env) => ({ ...outfitMulterOptions(e), dest: h.uploadDir }),
        }),
      ],
      controllers: [OutfitController, OutfitInternalController, DashboardMediaController],
      providers: [
        OutfitService,
        { provide: DB, useFactory: () => db },
        { provide: PG_POOL, useFactory: () => h.pool },
        { provide: STORAGE, inject: [ENV], useFactory: (e: Env) => new LocalDiskStorage(e.DATA_DIR) },
        // Local disk: no bucket reader, as in production with STORAGE_BACKEND=local.
        { provide: MEDIA_READER, useValue: null },
        { provide: STORED_FILE_READER, inject: [ENV, MEDIA_READER], useFactory: createStoredFileReader },
        {
          provide: DashboardMediaService,
          inject: [PG_POOL, ENV, MEDIA_READER, STORED_FILE_READER],
          useFactory: (p: Pool, e: Env, r: MediaReader | null, s: MediaReader) =>
            new DashboardMediaService(p, e, r, Date.now, s),
        },
        { provide: APP_GUARD, useClass: ApiKeyGuard },
      ],
    })
    class TestOutfitModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestOutfitModule] }).compile();
    const created = moduleRef.createNestApplication();
    configureApp(created);
    // Bound to 127.0.0.1 once, not supertest's per-request listen on `::`: on macOS another
    // process may hold 127.0.0.1 on the same ephemeral port, and requests then reach it.
    await created.listen(0, '127.0.0.1');
    return created;
  }

  beforeAll(async () => {
    await createEmptySchema(schemaName);
    h.pool = createTestPool(schemaName);
    await applyForwardMigration(h.pool);
    db = testDb(h.pool);
  });
  afterAll(async () => {
    await h.pool.end();
    await dropSchema(schemaName);
  });
  beforeEach(async () => {
    await truncateAll(h.pool);
    h.dataDir = await mkdtemp(join(tmpdir(), 'outfit-e2e-'));
    h.uploadDir = await mkdtemp(join(tmpdir(), 'outfit-e2e-uploads-'));
    h.app = await boot({});
  });
  afterEach(async () => {
    await h.app.close();
    try {
      // Every upload and result frees its temp file, refused requests included.
      expect(await readdir(h.uploadDir)).toEqual([]);
    } finally {
      await rm(h.dataDir, { recursive: true, force: true });
      await rm(h.uploadDir, { recursive: true, force: true });
    }
  });

  h.http = () => {
    const { port } = h.app.getHttpServer().address() as AddressInfo;
    return request(`http://127.0.0.1:${port}`);
  };
  h.reboot = async (env: Partial<Env>) => {
    await h.app.close();
    h.app = await boot(env);
  };
  return h;
}

export const authed = <T extends request.Test>(r: T): T => r.set('X-Api-Key', API_KEY);

export interface NodeView {
  id: string;
  type: string;
  x: number;
  y: number;
  prompt: string | null;
  cut_seconds: number | null;
  transition: string | null;
  output_job_id: string | null;
}
export interface EdgeView {
  id: string;
  source_id: string;
  target_id: string;
  slot: string;
  position: number;
}
export interface ProjectView {
  id: string;
  name: string;
  nodes: NodeView[];
  edges: EdgeView[];
  jobs: Array<{ id: string; node_id: string; kind: string; state: string; input: Record<string, unknown> }>;
  [k: string]: unknown;
}

/** A project with `outfits` outfit images and, when asked, a background. */
export async function createProject(
  h: Harness,
  opts: { outfits?: number; background?: boolean; name?: string } = {},
): Promise<ProjectView> {
  let req = authed(h.http().post('/api/dashboard/outfit/projects'))
    .field('name', opts.name ?? 'Dance test')
    .attach('character', JPEG, 'character.jpg');
  for (let i = 0; i < (opts.outfits ?? 2); i++) req = req.attach('outfits', i % 2 === 0 ? PNG : WEBP, `outfit-${i}.png`);
  if (opts.background) req = req.attach('background', JPEG, 'background.jpg');
  const res = await req;
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 201 });
  return res.body;
}

export interface Segment {
  image: NodeView;
  video: NodeView;
  frame?: NodeView;
}

/**
 * The seeded chain of a project, found by following its edges from the character: the input
 * nodes, then per segment its image, video and (all but the last) frame node, and the join.
 */
export function chainOf(p: ProjectView) {
  const node = (id: string) => p.nodes.find((n) => n.id === id)!;
  const into = (target: string, slot: string) => p.edges.filter((e) => e.target_id === target && e.slot === slot);
  const from = (source: string, slot: string) => p.edges.filter((e) => e.source_id === source && e.slot === slot).map((e) => node(e.target_id));
  const character = p.nodes.find((n) => n.type === 'character')!;
  const background = p.nodes.find((n) => n.type === 'background');
  const segments: Segment[] = [];
  let subject = character;
  for (;;) {
    const image = from(subject.id, 'subject')[0];
    if (!image) break;
    const video = from(image.id, 'image')[0]!;
    const frame = from(video.id, 'video')[0];
    segments.push({ image, video, ...(frame ? { frame } : {}) });
    if (!frame) break;
    subject = frame;
  }
  const outfits = segments.slice(1).map((s) => node(into(s.image.id, 'outfit')[0]!.source_id));
  const concat = p.nodes.find((n) => n.type === 'concat')!;
  return { character, background, outfits, segments, concat };
}

export interface ClaimedJob {
  id: string;
  claim: string;
  kind: string;
  input: Record<string, unknown>;
  input_count: number;
  attempts: number;
}

export async function claim(h: Harness, kinds?: string[]): Promise<ClaimedJob | null> {
  const res = await authed(h.http().post('/internal/outfit-jobs/claim')).send(kinds ? { kinds } : {});
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
  return res.body.job;
}

/** Posts an output for a claimed job: an image for image and frame jobs, an mp4 for the rest. */
export function postResult(
  h: Harness,
  job: { id: string; claim: string; kind: string },
  opts: { file?: Buffer; meta?: Record<string, unknown> } = {},
) {
  const isVideo = job.kind === 'video' || job.kind === 'concat';
  const file = opts.file ?? (isVideo ? MP4 : JPEG);
  const meta = opts.meta ?? (isVideo ? { width: 720, height: 1280, duration: 8, fps: 24 } : { width: 720, height: 1280 });
  return authed(h.http().post(`/internal/outfit-jobs/${job.id}/result`))
    .field('claim', job.claim)
    .field('meta', JSON.stringify(meta))
    .attach('file', file, isVideo ? 'output.mp4' : 'output.jpg');
}

/** Claims the one waiting job of `kind` and finishes it. */
export async function runNext(h: Harness, kind: string, opts: { meta?: Record<string, unknown> } = {}): Promise<string> {
  const job = await claim(h, [kind]);
  expect(job?.kind).toBe(kind);
  const res = await postResult(h, job!, opts);
  expect(res.status).toBe(200);
  expect(res.body.state).toBe('done');
  return job!.id;
}

export const dash = (h: Harness, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string) =>
  authed(h.http()[method](`/api/dashboard/outfit${path}`));

/** Presses Run on a node; expects the job to be queued. */
export async function run(h: Harness, nodeId: string): Promise<{ id: string; kind: string; input: Record<string, unknown> }> {
  const res = await dash(h, 'post', `/nodes/${nodeId}/run`);
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 201 });
  return res.body.job;
}

/** Run, finish through the worker, choose: the node's output is that job. */
export async function produce(h: Harness, nodeId: string, kind: 'image' | 'video' | 'concat', meta?: Record<string, unknown>): Promise<string> {
  await run(h, nodeId);
  const job = await runNext(h, kind, meta ? { meta } : {});
  const res = await dash(h, 'post', `/jobs/${job}/accept`);
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
  return job;
}

/** Sets a frame node's cut and finishes its frame job. */
export async function cutAt(h: Harness, frameNodeId: string, seconds: number): Promise<string> {
  const res = await dash(h, 'put', `/nodes/${frameNodeId}/cut`).send({ seconds });
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
  return runNext(h, 'frame');
}

/** Image, choose, video, choose for one segment; then its cut and frame when `cut` is given. */
export async function completeSegment(
  h: Harness,
  segment: Segment,
  cut?: number,
): Promise<{ image: string; video: string; frame?: string }> {
  const image = await produce(h, segment.image.id, 'image');
  const video = await produce(h, segment.video.id, 'video');
  if (cut === undefined || !segment.frame) return { image, video };
  return { image, video, frame: await cutAt(h, segment.frame.id, cut) };
}
