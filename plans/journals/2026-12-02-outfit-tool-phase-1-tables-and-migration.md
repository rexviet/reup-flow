---
title: "Outfit tool phase 1: tables and migration"
date: 2026-12-02
summary: "Three outfit tables with a reversible migration; review added the one-open-job guard and a composite key tying a job's outfit to its project."
---

# Outfit tool phase 1: tables and migration

## What happened
Implemented phase 1 of `plans/261202-1414-dance-outfit-change-tool/`: `outfit_projects`, `outfit_items`, `outfit_jobs`.
- Migration `services/downloader/migrations/261202-outfit-projects.sql` and `.down.sql` (drops the three tables; bucket objects stay).
- Drizzle tables in `services/downloader/src/db/schema.ts`; drift gate updated (`test/db/schema-migration.spec.ts`, `test/support/db.ts`).
- `scripts/apply-migrations.sh`, `scripts/migration-evidence.sql` (adoption surface) and `scripts/tests/apply-migrations.test.sh` (21 migrations, down round trip).
- Spec `services/downloader/test/db/outfit-projects-migration.spec.ts`: every CHECK, both open-job indexes, the composite key, cascades, accepted state walks (running -> pending -> running -> cancelled, running -> failed), down and re-up.

## Environment
- The live database is Supabase (lite stack); nothing was applied to it in this phase.
- Tests ran against the full-stack local Postgres (`reup-flow-postgres-1`, 127.0.0.1:5433) with `TEST_DATABASE_URL=postgres://reup:reup@localhost:5433/reup`. Backed it up first: `backups/local-reup-before-outfit-phase01-20261202-214026.dump`.
- `services/downloader` had no node_modules; ran `pnpm install --frozen-lockfile --filter downloader...`.

## Decisions
- Accepted-variant columns on `outfit_items` stay plain uuids (no FK to jobs), as planned.
- Review found phase 2 requires "one open job per item and kind, one open concat per project" (409) with no database guard. Added `outfit_jobs_one_open_idx` and `outfit_jobs_one_open_concat_idx`, the same pattern as `product_matches_one_open_idx`, so two quick Regenerate clicks cannot both pay the provider.
- Review also found a job could name project A with an item of project B. Replaced the item FK with `outfit_jobs_item_fkey (project_id, item_id) -> outfit_items (project_id, id)`; concat jobs pass via MATCH SIMPLE.
- Extra CHECKs beyond the plan: only concat has no item, only image/video name a provider, `error` <= 2000 chars (callers must truncate).

## Results
- `jest test/db/outfit-projects-migration.spec.ts test/db/schema-migration.spec.ts test/db/product-matches-migration.spec.ts`: 58/58 pass.
- `bash scripts/tests/apply-migrations.test.sh`: PASS.
- Full `test/db` before the review fixes: 299/301; `db.module.spec` hardcodes localhost:5432 (nothing listens there), `jobs.repository.spec` passed when re-run alone (timing under load).

## Next steps
- Phase 2: the heartbeat must answer 409 for a cancelled job (cancel clears the claim), and map unique violations on the open-job indexes to 409.
- Mutation check deferred to the end of the plan.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
