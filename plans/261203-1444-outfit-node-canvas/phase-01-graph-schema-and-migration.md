---
phase: 1
title: "Phase 1: Graph schema and migration"
status: done
priority: P2
effort: "0.5d"
dependencies: []
---

# Phase 1: Graph schema and migration

## Goal

Replace `outfit_items` with `outfit_nodes` and `outfit_edges`, key `outfit_jobs` by node, and move the per-project prompts, uploads, transition and final job onto nodes, in a new reversible migration.

## Context

- Applied on the real lite/Supabase DB on 2026-12-03: `services/downloader/migrations/261202-outfit-projects.sql`. Do not edit it; write a new file.
- Style to copy: that file (header comment, `BEGIN;`/`COMMIT;`, named CHECKs, partial unique indexes) and its `.down.sql`.
- `scripts/apply-migrations.sh` (`MIGRATIONS=(...)`, line 11) backs up, restore-tests, then applies; `scripts/lite.sh migrate` wraps it for the lite DB. `scripts/migration-evidence.sql` and `scripts/tests/apply-migrations.test.sh` list constraints per migration (phase 1 of the old plan updated both).
- Drizzle: outfit tables in `services/downloader/src/db/schema.ts` (around lines 440-560). The drift gate (`test/db/schema-migration.spec.ts`, `test/support/db.ts`) compares Drizzle with the migrations.

## Files to Create / Modify

- Create: `services/downloader/migrations/261203-outfit-node-canvas.sql`, `261203-outfit-node-canvas.down.sql`
- Modify: `services/downloader/src/db/schema.ts` (drop `outfitItems`, add `outfitNodes`, `outfitEdges`, change `outfitProjects`, `outfitJobs`)
- Modify: `scripts/apply-migrations.sh`, `scripts/migration-evidence.sql`, `scripts/tests/apply-migrations.test.sh`
- Modify: `services/downloader/test/support/db.ts` and `test/db/schema-migration.spec.ts` if they list outfit tables
- Create: `services/downloader/test/db/outfit-node-canvas-migration.spec.ts`

## Up migration

1. `DELETE FROM outfit_projects;` (cascades items and jobs; test data only, user decision; storage cleanup is phase 4's first step).
2. `outfit_jobs`: drop `outfit_jobs_item_fkey`, `outfit_jobs_item_check`, indexes `outfit_jobs_one_open_idx`, `outfit_jobs_one_open_concat_idx`, `outfit_jobs_item_idx`; drop `item_id`.
3. `DROP TABLE outfit_items;`
4. `outfit_projects`: drop `character_key`, `background_key`, `prompt_start`, `prompt_swap`, `prompt_dance`, `transition`, `final_job_id`. Keep `name`, providers, `video_seconds`, `video_size`, timestamps.
5. `outfit_nodes`:
   - `id uuid pk default gen_random_uuid()`, `project_id uuid not null references outfit_projects on delete cascade`
   - `type text not null` CHECK in (`character`,`outfit`,`background`,`image`,`video`,`frame`,`concat`)
   - `x double precision not null`, `y double precision not null`
   - `upload_key text`: CHECK `(type IN ('character','outfit','background')) = (upload_key IS NOT NULL)`
   - `prompt text`: CHECK `prompt IS NULL OR type IN ('image','video')`, length at most 20000
   - `cut_seconds double precision`: CHECK `> 0` and only on `frame`
   - `transition text`: CHECK in (`cut`,`flash`), only on `concat`
   - `output_job_id uuid` (no FK, as `outfit_items` did): the chosen variant, or the frame job of the current cut; CHECK null on input types
   - `created_at`, `updated_at`; `UNIQUE (project_id, id)`
6. `outfit_edges`:
   - `id uuid pk`, `project_id uuid not null`, `source_id uuid not null`, `target_id uuid not null`
   - `slot text not null` CHECK in (`subject`,`outfit`,`background`,`image`,`video`,`clip`)
   - `position smallint not null default 0 CHECK (position >= 0)`: clip order; 0 for every other slot
   - FKs `(project_id, source_id)` and `(project_id, target_id)` → `outfit_nodes (project_id, id) ON DELETE CASCADE`
   - CHECK `source_id <> target_id`; `CONSTRAINT outfit_edges_slot_key UNIQUE (target_id, slot, position) DEFERRABLE INITIALLY DEFERRED` (one edge per single slot, a unique clip order; deferred so a clip reorder can swap positions in one transaction); `UNIQUE (source_id, target_id, slot)`
   - Type rules (which source type may feed which slot) live in the service; a CHECK cannot see the node types.
7. `outfit_jobs`: add `node_id uuid not null`, FK `(project_id, node_id) → outfit_nodes (project_id, id) ON DELETE CASCADE`; unique `outfit_jobs_one_open_idx (node_id) WHERE state IN ('pending','running')`; index `outfit_jobs_node_idx (node_id, created_at DESC)`. `outfit_jobs_project_idx`, the claim index, `provider_task_id` and all state CHECKs stay.

Down: delete all rows, restore the 261202 shape exactly (drop nodes and edges, recreate `outfit_items`, the project columns, `item_id` and its constraints and indexes). Running down then up must leave the drift gate green.

## Tasks & Steps

1. Write up and down; update Drizzle with doc comments in the existing style.
2. Append to `MIGRATIONS`; add the new constraints to `migration-evidence.sql` and `apply-migrations.test.sh`.
3. Spec (`outfit-node-canvas-migration.spec.ts`): up on a database holding a 261202 project with items and jobs (rows are gone after); each new CHECK rejects a bad row (input node without upload, prompt on a frame node, cut on a video node, transition on an image node, self edge, second edge on a single slot, unknown slot); edge across projects refused by the composite FK; deleting a node cascades its edges and jobs; a second open job on one node violates the unique index; down restores the 261202 shape.

## Verification

- `pnpm --filter downloader test -- test/db/outfit-node-canvas-migration.spec.ts test/db/schema-migration.spec.ts` (the drift gate guards this schema change; nothing else)
- `bash scripts/tests/apply-migrations.test.sh`
- `pnpm --filter downloader exec tsc --noEmit` (expect errors only in `src/outfit/*`, fixed in phase 2)

## Success Criteria

- Up and down apply cleanly; every new CHECK, FK and unique index has a spec case.
- `apply-migrations.sh` lists the file and takes its backup before applying.
- Old project rows are gone after up; nothing outside the outfit tables changes.

## Implementation status (2026-12-03)

Done. Migration `261203-outfit-node-canvas.sql` + `.down.sql`, Drizzle `outfitNodes`/`outfitEdges`, node-keyed `outfitJobs`, script and evidence updates, spec. Not applied to the lite database (phase 4 does that).

- Review additions beyond the steps above: `outfit_edges_position_check` also requires `position = 0` on every slot but `clip` (otherwise a second `subject` edge at position 1 passes the slot key); up and down take `ACCESS EXCLUSIVE` locks first, so a project the running API inserts mid-migration cannot survive the DELETE.
- `scripts/migration-evidence.sql`: once `outfit_nodes` exists, the 261202 adoption surface is what 261203 kept of it (otherwise a ledger-less re-run reports a partial schema).
- Down restores names, types, constraints and indexes; re-added columns sit at the end of their tables.
- Results: `jest -i test/db/outfit-node-canvas-migration.spec.ts test/db/schema-migration.spec.ts` 52/52; `bash scripts/tests/apply-migrations.test.sh` PASS; `tsc --noEmit` errors only in `src/outfit/*`.
- For phase 2: `src/dashboard/dashboard.media.ts` still reads `outfit_items` and `character_key`/`background_key`; `outfit_edges_slot_key` is deferrable, so it is no `ON CONFLICT` target and a duplicate raises 23505 at COMMIT; validate `x`, `y`, `cut_seconds` as finite numbers (the CHECKs accept NaN/Infinity).

## Risks

- Dropping project columns breaks the running `nest` image until it is rebuilt: phase 4 migrates and rebuilds back to back.
