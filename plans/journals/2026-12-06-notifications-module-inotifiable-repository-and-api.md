---
title: "Notifications module: INotifiable, repository and API"
date: 2026-12-06
summary: "Phase 02: src/notifications with INotifiable, keyset-paged repository and /api/notifications; review caught a markRead race and a ms-rounding gap in as_of"
---

# Notifications module: INotifiable, repository and API

## What happened
Phase 02 of plan 261206-0932-notifications-and-channel-follow (worktree follow-notify).
New neutral module `services/downloader/src/notifications/`: `notifiable.ts` (`INotifiable`,
`NotificationDraft`, `NOTIFIABLE` symbol), `notifications.repository.ts` (plain SQL on a `Queryable`),
`notifications.service.ts`, `notifications.schemas.ts` (zod + base64url cursor), `notifications.controller.ts`
(`GET /api/notifications`, `POST :id/read`, `POST read-all`), `notifications.module.ts` (exports `NOTIFIABLE`
via `useExisting` and `NotificationsService`). `AppModule` imports it. `jobs.schemas.ts` now exports
`isHostOrSubdomainOf` so the external-target check (https + douyin.com only) reuses the dot-boundary logic.
The architecture spec now scans `src/notifications` for lane imports and requires the module in the
require-graph check. Tests went red first; 50/50 green on `reup-test-pg`, tsc and eslint clean.
Three hand mutations (no ON CONFLICT, no id tiebreak in the keyset, no now() cap) each turned a test red.

## Surprises
- The test DB clock runs ~93 ms behind the host. A test seeding "now" rows from `Date.now()` failed;
  time-sensitive seeds now come from the DB's own `now()`.
- Code review reproduced a real race: `markRead` as `UPDATE ... WHERE read_at IS NULL` plus a fallback
  SELECT returns `read_at = null` to a call that waited on a concurrent one (READ COMMITTED: the SELECT
  keeps the old snapshot) -> TypeError -> 500. Now a single
  `UPDATE ... SET read_at = coalesce(read_at, now()) RETURNING`, with an overlap test that waits until the
  second backend is blocked on the lock (`pg_stat_activity.wait_event_type = 'Lock'`).
- Postgres rounds `timestamptz(3)`, JS `Date` truncates. A server `as_of` from raw `now()` could land below
  a row inserted in the same millisecond, so read-all missed it. A 200-iteration test was red; `as_of` and
  the read-all cap are now `now()::timestamptz(3)`.

## Decision
`GET /api/notifications` also returns `as_of` (DB clock). The web sends that back to read-all
instead of the browser's clock, because a browser clock that runs slow would leave notifications the user
already saw unread (criterion 4). This is an additive contract change; phase-02 and phase-05 files were
updated. Accepted: `items` and `unread_count` come from two statements, so they can be off by one row
under a concurrent insert.

## Next steps
Phase 03 (AttentionNotifier) and 04 (follow lane) inject `NOTIFIABLE`; resolve goes through
`NotificationsService.openAttentionKeys/resolve`. Not committed (controller owns commits).

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
