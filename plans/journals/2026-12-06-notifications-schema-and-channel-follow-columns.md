---
title: Notifications schema and channel follow columns
date: 2026-12-06
summary: "Phase 01: notifications table, profiles.followed/follow_watermark, migration evidence; created_at at millisecond precision"
---

# Notifications schema and channel follow columns

## What happened
Phase 01 of plan 261206-0932-notifications-and-channel-follow (worktree follow-notify).
Added `services/downloader/migrations/261206-notifications.sql` (+ `.down.sql`): table `notifications`
(kind/target_type CHECKs, `notifications_dedupe_key_key` UNIQUE, `notifications_recent_idx (created_at DESC, id DESC)`,
partial `notifications_unread_idx (created_at) WHERE read_at IS NULL`) and `profiles.followed` / `profiles.follow_watermark`.
Drizzle `schema.ts` mirrors it; `schema-migration.spec.ts` was red first, then 31/31 green against `reup-test-pg`.

## Surprises
- The plan only named `apply-migrations.sh`, but that script asks `pg_temp.migration_present()` in
  `scripts/migration-evidence.sql` about every unrecorded migration and raises "Unknown migration" for a
  name with no WHEN branch. Added the 261206 entry and checked it returns t/f/t across up/down/up on a
  scratch database in `reup-test-pg`. Also bumped `scripts/tests/apply-migrations.test.sh` (22 -> 23, down chain);
  not run, it targets docker compose postgres.
- Code review caught a precision trap: `now()` stores microseconds, node-pg/Drizzle return a millisecond
  `Date`, so a phase-02 keyset cursor built from `Date` would skip rows that share the millisecond.

## Decision
`created_at` is `timestamptz(3)` (Drizzle `precision: 3`), with a test asserting `datetime_precision = 3`.
No grants to `localization`: only the downloader uses the table, like `outfit_*`.
A note went into phase-02 so the cursor relies on this.

## Next steps
Phase 02: `INotifiable`, repository and API on top of this schema. Not committed (controller owns commits).

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
