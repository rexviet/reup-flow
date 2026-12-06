---
title: "Attention keys per step, no dirty, and one snapshot for the notification list"
date: 2026-12-06
summary: "AttentionNotifier skips dirty and keys retrying/stuck by step; GET /api/notifications reads count, as_of and items in one REPEATABLE READ snapshot so read-all cannot mark an unseen row"
---

# Attention keys per step, no dirty, and one snapshot for the notification list

## What happened
Two follow-up fixes the user approved, in worktree follow-notify (plan 261206-0932-notifications-and-channel-follow).

1. `services/downloader/src/dashboard/attention.notifier.ts`: `dirty` no longer creates a notification (it holds while the
   admin is editing in Studio, so it was noise). `dirty` still shows in `/api/dashboard/attention`. An open `dirty`
   notification resolves through the normal resolve step, because its key is no longer seen; a test covers it.
   `retrying`/`stuck` keys are now `attention:<aweme>:<code>:g<gen>:<step>`. `AttentionItem` gained an optional
   `step` (the Temporal activity name), set in `dashboard.stage.ts`. A missing or blank step keys as `unknown`.
   This is an additive field in the dashboard response; the web ignores it.
2. `GET /api/notifications` used to run `list` and `unreadSummary` as two parallel statements. A row committed
   between them was counted and fell under `as_of` without being in `items`, so read-all with that `as_of` marked
   a row the user never saw. Now `NotificationsRepository.readSnapshot` runs both in one
   `REPEATABLE READ READ ONLY` transaction. The summary runs first, with `as_of = statement_timestamp()`,
   because the snapshot is taken at the first statement while `now()` is the earlier BEGIN.

Tests went red first. The race test wraps the DB handle: after the first notifications read returns, it inserts a
row (after `pg_sleep(0.005)`, so a same-millisecond tie is out of scope), and a gate holds back the next read.
It was red 6/6 with the old `Promise.all` and green 6/6 with the fix. Touched area (test/dashboard,
test/notifications, test/architecture, env): 480/480 green. tsc and eslint clean.

## Surprises
- The code review found my "connection goes back to the pool after a failed read" test was vacuous. With ROLLBACK
  deleted it still passed: a nested BEGIN only warns, and the next COMMIT closes the leaked transaction. The test
  now asks the backend directly (`transaction_read_only` if the pool hands back the same client, `state = 'idle'`
  otherwise). It goes red with ROLLBACK removed.
- First attempts at that check failed for real reasons. `pg_stat_activity` from `pool.query` often lands on the
  same client (pg-pool reuses the last released client), so it sees itself as `active`. And `xact_start` differs
  from `statement_timestamp()` by microseconds under the extended protocol.
- `PoolClient` is not assignable to a type with `connect?: () => Promise<PoolClient>`. The inner repository now
  gets `{ query }` only, which also means it cannot open a nested snapshot.

## Decision
- `as_of` stays a clock value. `useNotifications.ts` compares `read_at` against it, so as_of = max(created_at)
  was rejected.
- Not applied: the review's `date_trunc('ms', statement_timestamp()) - 1ms` would close the same-millisecond tie,
  but it breaks the earlier verified invariant "read-all with the list's as_of marks everything the list showed"
  (the 200-iteration test). Left for the user to decide.
- Accepted residual: an INSERT whose transaction began before the snapshot but committed after it can still have
  `created_at <= as_of` while invisible. The window is one autocommit INSERT's run time. Closing it exactly needs
  a non-timestamp watermark (a read-all contract change).

## Next steps
- The user decides on the trunc-1ms trade-off.
- After deploy, open `retrying`/`stuck` notifications with old keys resolve once and may notify once under the new
  key (only if an old build is live).
- Per-step keys still dedupe forever within one generation and step: the same step retrying again later in that
  generation does not notify again.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
