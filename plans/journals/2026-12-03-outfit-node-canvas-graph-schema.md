---
title: "Outfit node canvas: graph schema and migration"
date: 2026-12-03
summary: "Outfit projects become node and edge rows with node-keyed jobs, in a new reversible migration; review added a clip-only position check and up-front table locks."
---

# Outfit node canvas: graph schema and migration

## What happened
Implemented phase 1 of `plans/261203-1444-outfit-node-canvas/`.
- New migration `services/downloader/migrations/261203-outfit-node-canvas.sql` + `.down.sql`. Up deletes the old test projects, drops `outfit_items`, the project-level uploads, prompts, transition and final job, adds `outfit_nodes` and `outfit_edges`, and keys `outfit_jobs` by `node_id` (composite FK, one open job per node). Down restores the 261202 tables.
- Drizzle `outfitNodes` and `outfitEdges` in `src/db/schema.ts`, and changes to `outfitProjects` and `outfitJobs`. Updated the drift gate (`test/db/schema-migration.spec.ts`, `test/support/db.ts`).
- Updated `scripts/apply-migrations.sh` (22 migrations), `scripts/migration-evidence.sql` and `scripts/tests/apply-migrations.test.sh`.
- New spec `test/db/outfit-node-canvas-migration.spec.ts`. It covers: upgrading a database that holds 261202 rows; every node and edge CHECK; both composite FKs on edges and the one on jobs; the deferred slot key, including a swap inside one transaction; the one-open-job index; node and project cascades; and a down migration that restores the catalog shape.

## Environment
- Docker was not running. Started Docker Desktop and the compose `postgres` (127.0.0.1:5433), and backed it up before any test: `backups/reup-local-5433-261203-2123-before-outfit-node-canvas-tests.dump` (+ `.sha256`, `pg_restore -l` readable).
- Nothing was applied to the lite/Supabase database; phase 4 does that.

## Decisions
- **A ledger-less adoption trap.** `apply-migrations.test.sh` drops the ledger on a fully migrated database and reruns the migrations. With 261203 applied, the 261202 evidence surface (`outfit_items`, `item_id`, ...) is only partly present, so `migration_present` would raise "Partial schema". Fixed this the same way as the earlier glossary case: once `outfit_nodes` exists, the 261202 surface is what 261203 kept.
- **Review M1.** The slot key `(target_id, slot, position)` only means "one edge per single slot" if non-clip edges stay at position 0. Made it a CHECK: `outfit_edges_position_check` = `position >= 0 AND (slot = 'clip' OR position = 0)`. Added a spec case and an evidence entry.
- **Review M2.** `DELETE FROM outfit_projects` takes only row locks, so the old `nest` could insert a project between the DELETE and the DDL, and that project would survive with no nodes. Up and down now start with `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE` in a fixed order.
- **Column order after down.** `ADD COLUMN` appends, so column order after down differs from a fresh 261202 install. Noted this in the down file header; the restore check compares names, types, constraints and indexes.
- **A guard against a vacuous comparison.** The rollback test first asserts that both catalog snapshots contain known lines. Its first version matched the wrong text, and the guard went red, which showed it would catch an empty comparison.

## Results
- `TEST_DATABASE_URL=postgres://reup:reup@localhost:5433/reup npx jest -i test/db/outfit-node-canvas-migration.spec.ts test/db/schema-migration.spec.ts`: 52/52.
- `bash scripts/tests/apply-migrations.test.sh`: PASS (fresh, ledger-less upgrade, down round trip, restore).
- `tsc --noEmit`: errors only in `src/outfit/*` (expected; phase 2).
- No old suites and no mutation runs (deferred to the end of the plan).

## Next steps (phase 2)
- `src/dashboard/dashboard.media.ts:203` still reads `outfit_items` and `character_key`/`background_key`.
- `outfit_edges_slot_key` is deferrable. It cannot be an `ON CONFLICT` target, and a duplicate raises 23505 at COMMIT, so map it to 409 there.
- Validate that `x`, `y` and `cut_seconds` are finite; the CHECKs accept NaN and Infinity.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
