---
title: "AttentionNotifier: sweep attention into notifications"
date: 2026-12-06
summary: "Phase 03: timer sweep turns DashboardService.attention() into notifications; review caught false resolves when one workflow's activities fail to read"
---

# AttentionNotifier: sweep attention into notifications

## What happened
Phase 03 of plan 261206-0932-notifications-and-channel-follow (worktree follow-notify).
New `services/downloader/src/dashboard/attention.notifier.ts`: `draftsOf()` maps each attention reason to a
draft (`attention:<aweme>:<code>:g<gen|none>` -> video target; `attention:job:<id>:<status>` -> channel
target; body = action + channel name). `sweep()` creates each draft through `INotifiable`, then resolves
open attention keys that were not seen. `tick()` skips (and warns) while a sweep is in flight and logs a
failed sweep. The timer starts in `onModuleInit` (unref'd) and `onModuleDestroy` waits for a sweep in flight.
Wired in `DashboardModule` (imports `NotificationsModule`) via a factory. `NOTIFY_SWEEP_SECONDS`
(0..86400, default 60, 0 = off) in env.ts, docker-compose.yml (lite inherits) and .env.example.
Tests: 17 notifier cases on `reup-test-pg`, plus `attention.notifier.dashboard.spec.ts` through the real
`DashboardService` and repository on a scratch DB (fake Temporal): a failed video becomes a listed
notification and resolves once it downloads. That spec replaces the manual check, since no Temporal runs locally.
120/120 green across the touched suites; tsc and eslint clean. Hand mutations (drop the Temporal guard,
drop the overlap guard, read open keys after attention, drop the `complete` guard) each turned a test red.

## Surprises
- `DashboardService.attention()` returned `sources.postgres` widened to `string`; `satisfies Sources` was
  needed before the service could feed a typed consumer.
- `*.integration.spec.ts` means "needs live Douyin" in this repo's jest config and is ignored by default.
  The DB-through-dashboard spec had to be renamed `.dashboard.spec.ts` to run at all.
- Code review found a real false-close: when one workflow's `pendingActivities` fails or times out
  (1.5 s), the generation stays open with `pending: undefined`, `attentionOf` drops its retrying/stuck
  reasons, yet `sources.temporal` is still `ok`. The sweep then resolved them for good (dedupe means
  they never come back). Fix: `attention()` now also returns `complete`, false in that case, and the sweep skips
  resolve. Additive field on `GET /api/dashboard/attention`.

## Decisions
- Open keys are read before `attention()`, so a key another instance opens mid-sweep is never resolved
  from an older view (a test inserts a row inside `attention()` to prove it).
- One bad draft is logged and skipped; the others and the resolve step still run.
- No partial index for `openAttentionKeys()`: the table is small, and the query runs once a minute.
- Accepted limitation: dedupe by key means a reason that clears and returns with the same key stays
  resolved, and title/body keep their first values. This hits `retrying`/`stuck` (no step name in key)
  and `dirty` hardest. Open question for the user: should `dirty` be a notification at all?

## Next steps
Phase 04 (follow lane) is independent. `compose-constraints.spec.ts` has 3 failures in other services'
env allowlists (localization-starter, worker-agents, worker-media), reproduced without this phase's
compose line. They come from other uncommitted work in the tree. Not committed (controller owns commits).

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
