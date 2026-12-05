---
title: "Outfit tool phase 2: dashboard and worker API"
date: 2026-12-02
summary: "NestJS outfit module with workflow rules, worker claim/input/result/heartbeat routes and outfit media links on both storage backends; review found a float4 cut comparison that would have wiped later outfits."
---

# Outfit tool phase 2: dashboard and worker API

## What happened
Implemented phase 2 of `plans/261202-1414-dance-outfit-change-tool/` in `services/downloader`:
- `src/outfit/`: `outfit.module.ts`, `outfit.controller.ts` (`api/dashboard/outfit`), `outfit.internal.controller.ts` (`internal/outfit-jobs`), `outfit.service.ts` (rules), `outfit.repo.ts` (claim SQL copied from product matches), `outfit.schemas.ts`, `outfit-keys.ts`, `default-prompts.ts` (both prompt sets verbatim).
- `src/dashboard/stored-file-reader.ts`: reads `Storage` keys back on S3 (bucket reader + `S3_KEY_PREFIX`) and local disk (`DATA_DIR`). Used by the outfit media links and the worker input route.
- Media kinds `outfit_job`, `outfit_upload` in `media-token.ts` / `dashboard.media.ts`, new route `POST /api/dashboard/media-links/outfit`.
- Env: `OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER`, `OUTFIT_UPLOAD_MAX_BYTES`.
- Tests: `test/outfit/outfit.e2e-spec.ts`, `test/outfit/outfit.internal.e2e-spec.ts`, harness `test/outfit/outfit-harness.ts` (real guard, multer, local-disk storage, per-run schema); `media-token.spec.ts` and `env.spec.ts` extended.

## Environment
- Full-stack local Postgres `reup-flow-postgres-1` on 5433, started for the run and stopped after. Backup first: `backups/local-reup-before-outfit-phase02-20261202-215923.dump`. Tests only create and drop per-run `test_*` schemas. Live Supabase not touched.

## Decisions
- Output keys get a per-call upload folder (`outfit/<p>/<job>/<upload>/output.<ext>`), as product covers do: a late result from an expired lease writes and removes only its own file.
- File types are sniffed from the first bytes; the name and the client's mime are ignored.
- Media tokens: an outfit kind accepts only a uuid id, a video kind only a numeric id.
- Media links for the tab use a sibling route rather than overloading the `media-links` body; the outfit files work on local disk too, the review media stay S3-only.
- The last outfit's cut only trims; no frame job is queued for it.

## Review (code-reviewer subagent) and fixes
- **High:** `cut_seconds` is float4, so re-sending the same player time (2.7333333333333334) compared unequal and wiped every later outfit. Fixed with a 1 ms tolerance; test added. (Alternative not taken: change the column to double in phase 1's migration.)
- **Follow-up:** the user chose the double after all; `cut_seconds` is now `double precision` (migration edited in place, never applied) and the tolerance is replaced by plain equality.
- **High:** changing the last outfit's video cleared nothing, so the stale final join stayed accepted. The final is now cleared on any image, video or cut change.
- **Medium:** resets left open jobs built from the cleared inputs, which then blocked retries with a 409 and still cost provider calls. Resets now cancel them (`cancelled_job_ids`).
- **Medium:** old variants built from obsolete inputs could be accepted. Accept now checks the job's inputs against the current upstream (409 otherwise). This is stricter than the phase text ("done, own item, right kind").
- **Medium:** the result route leaked multer temp files on a bad `:id`, because pipes run after the interceptor. The id is now validated inside the `try/finally`, and the harness asserts the temp directory is empty after every test.
- **Low:** uppercase uuids are lowercased; `outfits[]` is accepted; tests now plant foreign and out-of-shape keys.

## Results
- `TEST_DATABASE_URL=postgres://reup:reup@localhost:5433/reup npx jest test/outfit`: 52/52, eight runs in a row green.
- Affected suites (`test/dashboard`, `test/products`, `test/auth` incl. real-AppModule every-route spec, `test/architecture`, `env.spec`, schema and outfit migration specs): 581/582 in one parallel run. The failure (`dashboard.media.e2e-spec`) and a later `products.e2e-spec` one passed on rerun. Both suites call supertest's per-request listen.
- `pnpm lint`, `pnpm build`: clean.

## Lesson
The first outfit runs failed at random with 404s and wrong content types. The cause was supertest's per-request `listen(0)` on `::`. On macOS another jest worker can hold `127.0.0.1` on the same ephemeral port, so a request can reach another worker's app. The harness now binds once to `127.0.0.1`. The older suites that still use `request(app.getHttpServer())` probably explain the intermittent failures in parallel runs.

## Next steps
- Phase 7 builds against the contract recorded in the phase file's implementation notes.
- Mutation check deferred to the end of the plan.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
