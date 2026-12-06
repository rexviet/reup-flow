---
phase: 1
title: "Phase 1: Data model and migration"
status: done
priority: P2
effort: "0.5d"
dependencies: []
---

# Phase 1: Data model and migration

## Goal

Add three tables (`outfit_projects`, `outfit_items`, `outfit_jobs`) with a reversible migration, Drizzle definitions and a migration spec.

## Context

- Schema: `services/downloader/src/db/schema.ts`. The closest model is `productMatches` (around line 382): a `state` text column, `claim uuid`, `lease_expires_at`, `attempts`, and partial indexes on open rows.
- Migrations are hand-written SQL named `YYMMDD-kebab-slug.sql` with a matching `.down.sql`, each wrapped in `BEGIN;` / `COMMIT;`. Example: `services/downloader/migrations/261126-product-matches.sql`.
- `scripts/apply-migrations.sh` lists every migration in its `MIGRATIONS=(...)` array (line 11) and takes a `pg_dump` backup before applying. The new file must be added there by hand.
- Migration specs live in `services/downloader/test/db/` (see `schema-migration.spec.ts`).

## Files to Create / Modify

- Create: `services/downloader/migrations/261202-outfit-projects.sql`
- Create: `services/downloader/migrations/261202-outfit-projects.down.sql`
- Modify: `services/downloader/src/db/schema.ts` (three `pgTable` definitions)
- Modify: `scripts/apply-migrations.sh` (append to `MIGRATIONS`)
- Modify: `scripts/migration-evidence.sql` if it lists tables per migration (check first)
- Create: `services/downloader/test/db/outfit-projects-migration.spec.ts`

## Table design

`outfit_projects`
- `id uuid pk default gen_random_uuid()`, `name text not null`
- `character_key text not null`: storage key of the uploaded character image
- `background_key text`: storage key of the optional background image, null when there is none
- `prompt_start text not null`, `prompt_swap text not null`, `prompt_dance text not null`: seeded by the API from the plain set or the background set in `plan.md`, depending on `background_key`, not by SQL
- `image_provider text not null`, `video_provider text not null`: provider ids, default from env at creation
- `video_seconds smallint not null default 8`, `video_size text not null default '720x1280'`
- `transition text` (`cut` or `flash`, CHECK), `final_job_id uuid` (latest accepted concat job, nullable)
- `created_at`, `updated_at`

`outfit_items`: one row per outfit, in order
- `id uuid pk`, `project_id uuid not null references outfit_projects on delete cascade`
- `position smallint not null` (0-based), unique `(project_id, position)`
- `outfit_key text not null`
- `image_job_id uuid`, `video_job_id uuid`: the accepted variants, nullable
- `cut_seconds double precision` (CHECK `> 0`), `frame_job_id uuid`: the frame job for the current cut, nullable

`outfit_jobs`: every generation or ffmpeg run, kept as history
- `id uuid pk`, `project_id uuid not null references outfit_projects on delete cascade`, `item_id uuid references outfit_items on delete cascade` (null for `concat`)
- `kind text not null` CHECK in (`image`, `video`, `frame`, `concat`)
- `provider text` (null for `frame` and `concat`)
- `input jsonb not null`: prompt, ordered input storage keys, parameters (cut seconds, transition, clip list). Frozen at enqueue time so a later prompt edit does not change a running job.
- `state text not null default 'pending'` CHECK in (`pending`, `running`, `done`, `failed`, `cancelled`)
- `claim uuid`, `lease_expires_at timestamptz`, `attempts integer not null default 0`
- `output_key text`, `output_meta jsonb` (mime, width, height, duration, fps), `error text`
- `created_at`, `updated_at`
- CHECK: a `running` row has `claim` and `lease_expires_at`; a `done` row has `output_key`. Copy the shape of the product-match CHECKs.
- Index: `(created_at) WHERE state IN ('pending','running')` for the claim query; `(item_id, created_at desc)` for the variant list.

Accepted-variant columns on `outfit_items` are plain `uuid` columns without foreign keys to `outfit_jobs`. That avoids a circular dependency between the two tables. The service checks that the job belongs to the item.

## Tasks & Steps

1. Read `261126-product-matches.sql` and its down file, and copy their structure and CHECK style.
2. Write the up migration and the down migration (drop the tables in reverse order).
3. Add the Drizzle tables to `schema.ts` with doc comments in the existing style.
4. Add the migration to `scripts/apply-migrations.sh`.
5. Write the spec: up applies on a fresh database, the CHECKs reject an invalid `kind`, a `running` row without a claim and a `done` row without `output_key`, the cascade deletes items and jobs, and down removes everything.
6. Mutation check (deferred to the end of the plan, per the project's practice): drop one CHECK and confirm the spec goes red.

## Todo

- [x] Up and down migrations (`261202-outfit-projects.sql`, `.down.sql`)
- [x] Drizzle tables in `schema.ts`; drift gate (`schema-migration.spec.ts`, `test/support/db.ts`) updated
- [x] `apply-migrations.sh`, `migration-evidence.sql` and `scripts/tests/apply-migrations.test.sh` updated
- [x] Migration spec `test/db/outfit-projects-migration.spec.ts`
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

Added during review, beyond the table design above:
- `outfit_jobs_one_open_idx (item_id, kind)` and `outfit_jobs_one_open_concat_idx (project_id)`: partial unique indexes on open jobs, the database guard for phase 2's "one open job per item and kind, one open concat per project" (409 on a unique violation, as in `product_matches_one_open_idx`).
- `outfit_jobs_item_fkey`: a composite key `(project_id, item_id) -> outfit_items (project_id, id)`, so a job's outfit is always in the job's project. Concat jobs (no item) are skipped by MATCH SIMPLE.
- `outfit_jobs_project_idx (project_id, created_at desc)`: lists the concat variants, which have no item.
- Extra CHECKs: `outfit_jobs_item_check` (only concat has no item), `outfit_jobs_provider_check` (only image and video name a provider), `input`/`output_meta` are JSON objects, `error` at most 2000 chars (the worker or API must truncate), `name` 1-200 chars, `video_size` is `<w>x<h>`.
- `cut_seconds` is `double precision`, not `real` (changed in place before the migration was ever applied): a float4 does not read back the player's time bit-equal, so the same cut compared unequal.
- For phase 2: cancelling a running job clears its claim (the claim CHECK), so the heartbeat must answer 409 for a cancelled job or the worker keeps polling the provider.
- `outfit_jobs.provider_task_id text` (added 2026-12-03, in place: the migration was never applied to a real database): the provider's task id of a video job, stored by the worker right after submit, so a job claimed again after its worker died resumes the paid task instead of paying for a new one. `outfit_jobs_provider_task_check`: only `kind = 'video'`, and `^[A-Za-z0-9._:-]{1,200}$` (it goes into the provider's URL path). Kept after the job ends. Spec cases and `migration-evidence.sql` updated.

## Verification

- `pnpm --filter downloader test -- test/db/outfit-projects-migration.spec.ts`
- `bash scripts/tests/apply-migrations.test.sh`

## Success Criteria

- The up and down migrations apply cleanly, and the spec covers every CHECK and the cascade.
- `apply-migrations.sh` takes its backup and applies the new file.
