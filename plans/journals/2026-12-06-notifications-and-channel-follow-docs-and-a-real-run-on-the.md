---
title: "Notifications and channel follow: docs and a real run on the lite stack"
date: 2026-12-06
summary: "Migration 261206-notifications applied to Supabase after a verified backup; nest and web ran worktree code, a real followed channel raised real notifications; stack returned to the main checkout's images"
---

# Notifications and channel follow: docs and a real run on the lite stack

## What happened
Last phase of plan 261206-0932-notifications-and-channel-follow, in worktree follow-notify.

- Migration: ran the worktree's `scripts/apply-migrations.sh` with the lite compose settings (what
  `scripts/lite.sh migrate` does, minus `docker compose up -d postgres`). Backup
  `backups/migrations-20261206-132239-37299.dump` (worktree, 99 KB) restored into a scratch DB before
  `apply 261206-notifications.sql`. `.env`/`.env.lite` were symlinked from the main checkout for the run
  and removed afterwards.
- Tagged the running `reup-lite-nest`/`reup-lite-web` images `:main-backup`, built both from the worktree,
  `FOLLOW_POLL_MINUTES=1 docker compose up -d --no-deps nest web`. Nothing else was recreated.
- Real run: the first sweep raised the existing `old_generation_awaiting_review` notification; clicking it
  opened `#/video/<id>` and unread went 1 -> 0. Following the only channel (watermark NULL) recorded a
  baseline and notified nothing; moving the watermark back 1 s gave exactly one `new_video:<aweme>`
  notification, which opened the real Douyin page in a new tab. Moving it back a month gave 20 new videos,
  19 new rows (one deduped), so the card showed 10 rows with "19 chưa đọc", the page showed 21, the API
  paged 21 unique ids in pages of 4, and read-all took unread to 0.
- Restored: unfollowed, `follow_watermark` back to NULL, images retagged to the backups, and
  `scripts/lite.sh compose up -d --no-deps --no-build nest web` from the main checkout. Old code boots on
  the new schema (dashboard routes 200, `/api/notifications` 404).
- Docs: `docs/admin-dashboard.md` gets "Thông báo" (replaces "Cần xử lý", keeps the code table, notes that
  `dirty` is not notified and that retrying/stuck keys carry the step, documents `as_of`) and
  "Follow kênh". `.env.lite.example` gets the four variables commented out, because a live line there
  overrides `.env`. Report: `plans/reports/e2e-261206-notifications-and-channel-follow.md`.

## Surprises
- `docker compose up -d postgres` from a worktree would recreate the shared psql client container with a
  bind mount into the worktree (the compose files differ only by path), so the migration skipped it.
- The worktree's `docker-compose.lite.yml` pins Temporal 1.8.0 while the main checkout runs 1.10.1;
  `--no-deps` kept Temporal out of it.
- The main checkout carries three uncommitted collection migrations that are already in the ledger; the
  worktree's list does not name them, which is harmless (each file is skipped or absent).

## Review
A code-reviewer pass on the doc/config diff found every checked claim correct and three Medium gaps, all
fixed: the doc now says a dedupe key is kept forever (a reason that clears and returns under the same key,
e.g. a retried job blocked again, does not notify again, and the first title/body stay); the "read not
stored, stay on the page" rule covers only `video`/`channel` (`external` opens its tab first); the sidebar
route list was stale. Lows also applied: job key and newest-job rule, `gnone`/`unknown`, 400 vs 404,
read-all capped at the database `now()`, `pending` enumerate jobs, `LANES_ENABLED`, value ranges, and the
`.env.lite.example` wording. A `lane.runner.ts` docblock that had landed above `markAlive` was moved back
to `clearHold` (comment only).

## Decision
- The 21 real notifications stay (all read): deleting them was out of the approved scope.

## Next steps
- Not reproduced live, covered by tests: read-all leaving a later notification unread, an attention reason
  resolving, and the blocked/parser-error path of the follow lane.
- Deploying the feature for real still needs the worktree merged into the branch the lite stack runs from.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
