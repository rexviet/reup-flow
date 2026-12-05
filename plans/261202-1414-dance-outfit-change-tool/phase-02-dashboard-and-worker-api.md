---
phase: 2
title: "Phase 2: Dashboard and worker API"
status: done
priority: P2
effort: "1.5d"
dependencies: [1]
---

# Phase 2: Dashboard and worker API

## Goal

Add a NestJS `outfit` module with dashboard routes for the tab, internal routes for the worker, workflow rules enforced on the server, and signed media links for outfit assets.

## Context

- Every route sits behind the global `ApiKeyGuard` (`services/downloader/src/auth/api-key.guard.ts`, registered in `app.module.ts`).
- Worker-side pattern: `services/downloader/src/products/matches.internal.controller.ts` (`claim`, `:id/result`) and `matches.service.ts` (claim with `FOR UPDATE SKIP LOCKED`, a 10-minute lease, up to 3 attempts, and a result accepted only under the current claim, 409 otherwise).
- Request validation uses `ZodValidationPipe` (`services/downloader/src/jobs/zod-validation.pipe.ts`).
- Storage: the `Storage` interface (`services/downloader/src/storage/storage.interface.ts`) streams `put(key, stream, expectedBytes)` atomically. There is no read method on the interface, so reading goes through the media reader used by `dashboard.media.controller.ts` (`MEDIA_READER`, built by `createS3MediaReader`) or a local-disk equivalent. Check both backends.
- Signed media: tokens in `media-token.ts` carry `awemeId.generation.kind`, and `dashboard.media.ts` resolves a kind to a storage key. `product_cover` (around line 158) is the precedent for a non-video kind.
- No multipart upload exists yet. `@nestjs/platform-express` is installed and ships multer, so `FilesInterceptor` is available.

## Files to Create / Modify

- Create: `services/downloader/src/outfit/outfit.module.ts`
- Create: `services/downloader/src/outfit/outfit.controller.ts` (`api/dashboard/outfit`)
- Create: `services/downloader/src/outfit/outfit.internal.controller.ts` (`internal/outfit-jobs`)
- Create: `services/downloader/src/outfit/outfit.service.ts` (workflow rules)
- Create: `services/downloader/src/outfit/outfit.repo.ts` (SQL: claim, result, lists)
- Create: `services/downloader/src/outfit/outfit.schemas.ts` (zod)
- Create: `services/downloader/src/outfit/default-prompts.ts` (both sets from `plan.md`, verbatim: START, SWAP, DANCE and START_BG, SWAP_BG, DANCE_BG)
- Modify: `services/downloader/src/app.module.ts` (import the module)
- Modify: `services/downloader/src/dashboard/media-token.ts` and `dashboard.media.ts` (new kind `outfit_job`: the token's id field carries the job id, and it resolves to `outfit_jobs.output_key`; also `outfit_upload` for character and outfit images)
- Modify: `services/downloader/src/config/env.ts` (`OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER`, default `muse2api`; upload size limit)
- Create: `services/downloader/test/outfit/outfit.e2e-spec.ts`, `services/downloader/test/outfit/outfit.internal.e2e-spec.ts`

## Dashboard routes (`/api/dashboard/outfit`)

| Method and path | Purpose |
|---|---|
| `POST /projects` (multipart: `name`, `character`, `outfits[]` in order, optional `background`) | Create the project and its items, store the uploads, seed the prompts from the background set when `background` is present and from the plain set otherwise. Images only, size-limited. |
| `GET /projects`, `GET /projects/:id` | List; detail with items, every job per item (variants), accepted ids, cut points and the final job |
| `PATCH /projects/:id` | Edit the prompts, providers or transition. Running jobs keep their frozen input. |
| `DELETE /projects/:id` | Delete the rows and the project's storage prefix |
| `POST /items/:id/image` | Enqueue an image job (first run and regenerate are the same call) |
| `POST /items/:id/video` | Enqueue a video job from the accepted image |
| `POST /jobs/:id/accept` | Mark an image or video job as the item's accepted variant |
| `PUT /items/:id/cut` (`{ seconds }`) | Set the cut point and enqueue a frame job |
| `POST /projects/:id/concat` (`{ transition }`) | Enqueue the concat job |
| `POST /jobs/:id/cancel` | Cancel a pending job. A running job is marked cancelled and its result is dropped. |

Media for the UI comes through the existing `POST /api/dashboard/media-links` flow with the new kinds, so `<img>` and `<video>` work without the API key.

## Workflow rules (in `outfit.service.ts`)

- Image job for position 0: inputs `[character_key, outfit_key]`, or `[character_key, outfit_key, background_key]` when the project has a background; prompt `prompt_start`.
- Image job for position k > 0: needs item k-1's frame job `done`; inputs `[frame output_key, outfit_key]`, prompt `prompt_swap`. Otherwise 409 with a clear reason.
- Video job: needs an accepted image; input `[image output_key]`, prompt `prompt_dance`, `video_seconds`, `video_size`.
- Accept: the job must be `done`, belong to the item and have the right kind.
- Cut: needs an accepted video; `0 < seconds < output_meta.duration`. Optional on the last item, where it trims the end.
- **Downstream reset.** Accepting a different image on item k clears item k's accepted video, cut and frame job. Accepting a different image or video, or changing the cut, on item k clears the accepted image, video, cut and frame of every item after k, because they were built from the old frame. Job history stays. The response says what was reset so the UI can warn first. (The image case reset only item k until 2026-12-03; the user decided it resets the later items too, as a video does.)
- Concat: needs an accepted video on every item and a `done` frame job on every item except the last. Input is the ordered clip list `[{ video_key, cut_seconds | null }]` plus the transition.
- Only one open (`pending` or `running`) job per item and kind, and one open concat per project. A second request answers 409.

## Internal routes (`/internal/outfit-jobs`), for the worker

| Method and path | Purpose |
|---|---|
| `POST /claim` (`{ kinds?: [...] }`) | Oldest pending job under a fresh claim and lease, or `{ job: null }`. Lease is 30 minutes, because video generation is slow. At most 3 attempts; the last one fails the job. |
| `GET /:id/inputs/:index?claim=` | Streams input file `index`, only under the current claim |
| `POST /:id/result` (multipart: `claim`, `file`, `meta` JSON; or JSON `{ claim, error }`) | Store the output under `outfit/<project>/<job>/output.<ext>`, set `done` or `failed`, 409 if the claim is stale. A job cancelled while running accepts the call and drops the file. |
| `POST /:id/heartbeat` (`{ claim }`) | Extend the lease while a long provider poll runs |
| `POST /:id/provider-task` (`{ claim, task_id }`) | Added 2026-12-03. Store the provider task id a video job's worker just submitted, so a reclaim resumes it |

The worker never needs storage credentials. Media moves through these routes.

## Tasks & Steps

1. Read `matches.service.ts` and its repo functions in full. Copy the claim and result SQL, including the stale-claim re-check inside the result transaction.
2. Write the zod schemas and the repo.
3. Write the service rules above. Every rule gets a test.
4. Write both controllers and register the module.
5. Add the two media kinds. Resolving an unknown or foreign id returns nothing, as today.
6. Write the e2e specs against the real test database and local-disk storage (see `test/support/db.ts`): create a project with uploads, with and without a background (the seeded prompts and the position-0 inputs differ); the enqueue rules and their 409s; downstream reset; claim, input, result and heartbeat; stale claim answers 409; lease expiry and reclaim; the attempt limit; cancel while running; concat preconditions; media links for both kinds.

## Todo

- [x] `outfit` module: dashboard controller, internal controller, service (workflow rules), repo, zod schemas, default prompts (both sets verbatim)
- [x] Registered in `app.module.ts`; env `OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER` (default `muse2api`), `OUTFIT_UPLOAD_MAX_BYTES` (default 20 MB)
- [x] Media kinds `outfit_job` and `outfit_upload`, readable on both storage backends
- [x] E2e specs `test/outfit/outfit.e2e-spec.ts` and `test/outfit/outfit.internal.e2e-spec.ts` (52 tests)
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

Where the code differs from, or adds to, the text above (phase 7 builds against these):
- **Media links** use a sibling route `POST /api/dashboard/media-links/outfit` with `{ items: [{ kind: 'outfit_job', id }, { kind: 'outfit_upload', id, role: 'character'|'background'|'outfit' }] }` (character and background take the project id, outfit the item id). Signed URLs go through the existing `GET /api/dashboard/media/:token`. The token's id field is a uuid for the outfit kinds and a video id for the others, never across; for `outfit_upload` the generation field carries the role. Ids are lowercased on input.
- **Both backends.** Outfit files are `Storage` keys, read back through a new `STORED_FILE_READER` (`src/dashboard/stored-file-reader.ts`): the bucket reader plus `S3_KEY_PREFIX` on S3, `DATA_DIR` on local disk. The review media stay S3-only (503 on local disk, as before).
- **Keys.** Uploads: `outfit/<project>/uploads/{character,background,outfit-<n>}.<ext>`. Outputs: `outfit/<project>/<job>/<upload uuid>/output.<ext>` — the extra upload folder (as for product covers) means a late result from a worker whose lease ran out never overwrites or removes the accepted file. The type comes from the file's first bytes (jpg, png, webp; mp4 for video and concat outputs), never from the name. A served key must match these shapes and lie under the row's own project.
- **Uploads.** Multipart field `outfits` repeated (or `outfits[]`, not both). Multer writes to a temp directory, never memory; every request frees its temp files, refused ones included. Result upload limit 200 MB.
- **Worker result** `meta` is optional JSON `{ width, height, duration, fps }`; `duration` is required for video and concat outputs (the cut needs it). The server adds `mime`. The error is cut to 2000 characters.
- **Claim** answers `{ job: { id, claim, project_id, item_id, kind, provider, input, input_count, attempts, provider_task_id, lease_expires_at } }`. `provider_task_id` is null unless an earlier attempt of a video job already submitted (and paid for) a provider task; the worker then resumes that task.
- **Provider task** (`POST /:id/provider-task`, added 2026-12-03): strict `{ claim, task_id }` (task id `^[A-Za-z0-9._:-]{1,200}$`), stored in one statement only while the claim is current, only on a video job, and never over a different id already stored (the same id again is 200). 409 otherwise (stale claim, cancelled, not a video, another id), 404 for an unknown job. The id stays on the row after the job ends. Input shapes: image `{ prompt, inputs }`; video `{ prompt, inputs, seconds, size }`; frame `{ inputs, seconds }`; concat `{ inputs, clips: [{ video_key, cut_seconds }], transition }` (input `i` is clip `i`).
- **Cancel while running**: heartbeat and input answer 409; a result (file or error) answers `{ state: 'cancelled' }` and keeps nothing.
- **Rules added in review:**
  - Accept also requires the job to be built from what is accepted upstream now (image k from outfit k-1's current frame, video from the accepted image, concat from the current clips); an older variant is 409.
  - A different image on outfit k resets the outfits after k (2026-12-03, the user's decision), as a different video does: their image was built from k's old frame.
  - A reset cancels the open jobs of the kinds it cleared (reported as `cancelled_job_ids` per reset entry), so the outfit is free for a new job at once.
  - A changed cut cancels the open frame job of the old cut.
  - The accepted join (`final_job_id`) is cleared whenever an accepted image, video or cut changes, including on the last outfit; `accept` of a concat job sets it.
  - Cuts compare with plain equality. Review first added a 1 ms tolerance for a float4 column; the column is now `double precision`, so the player's time reads back bit-equal and the tolerance is gone.
- **Last outfit**: a cut only trims the end and queues no frame job; `seconds: null` clears it.
- **Delete** removes the keys the rows recorded (uploads and outputs), not a prefix listing; `Storage` has no list.

## Verification

- `pnpm --filter downloader test -- test/outfit`
- `pnpm --filter downloader lint` and `pnpm --filter downloader build`

## Success Criteria

- Every rule above has a passing e2e test that fails when the rule is removed. The mutation run happens at the end of the plan.
- The worker can run a job using only the internal routes and the shared `API_KEY`.

## Risks

- Large video uploads through a multipart result call. Videos are about 5 to 20 MB, so set the multer limit to 200 MB and stream to storage instead of buffering.
