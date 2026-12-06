---
title: "Channel follow: PATCH switch and follow lane"
date: 2026-12-06
summary: "Phase 04: followed switch on PATCH /api/profiles, channels() returns followed, ChannelFollowLane polls followed channels into notifications; review caught a disable path with no test and a stale-alert that scaled with channel count"
---

# Channel follow: PATCH switch and follow lane

# Channel follow: PATCH switch and follow lane

## What happened
Phase 04 of plan 261206-0932-notifications-and-channel-follow (worktree follow-notify).
- `PATCH /api/profiles/:secUserId` now takes `{ auto_localize?, followed? }` (at least one field, else 400)
  and returns `{ sec_user_id, auto_localize, followed }` as stored. `setProfileSwitches` in
  `intake.repository.ts` clears `follow_watermark` only when follow goes from off to on
  (`CASE WHEN followed THEN follow_watermark END` reads the old row). Turning it on again while on keeps the watermark.
- `GET /api/dashboard/channels` items carry `followed`.
- New `src/db/follow.repository.ts`: `listPollableChannels` (followed, no job in `pending`/`enumerating`)
  and `advanceWatermark`, a compare-and-set on the watermark the poll started from plus `followed = true`.
- New `src/lanes/channel-follow.lane.ts` (`LaneRunner`, name `channel-follow`, `idleDelayMs = FOLLOW_POLL_MINUTES`).
  It reads one page per channel with a cancellable gap between channels, and maps items with
  `aweme.mapper`, skipping image posts and items that have no create_time or a non-numeric id. A blocked
  page (empty list with `has_more`) or a parser error is logged and leaves the watermark alone. The first
  poll only records the watermark. Later polls save `channel_new_video` drafts oldest first and then
  advance the watermark.
- `LanesModule` imports `NotificationsModule`. `followLaneFrom(env)` returns null when `FOLLOW_POLL_MINUTES=0`,
  and `followLanes()` keeps that null out of `LANES`.
- Env: `FOLLOW_POLL_MINUTES` (0..1440, default 30), `FOLLOW_CHANNEL_GAP_SECONDS` (0..3600, default 5) and
  `FOLLOW_PAGE_SIZE` (1..50, default 20) are in env.ts, the nest service in docker-compose.yml, and .env.example.
- Tests (all on `reup-test-pg`): 16 lane cases with a scripted parser built from the real enumerate fixture
  (a pinned old video first, blocked page, ParserRejectedError, ParserUnavailableError, a notifiable that
  fails on the 2nd save, a follow toggle during a request), 2 wiring cases, profile PATCH cases, channels().
  526/526 green across test/lanes/channel-follow*, lane.runner, lane.supervisor, test/dashboard, env,
  architecture and notifications. tsc and eslint are clean.

## Surprises
- `test/support/fixed-env.ts` had not compiled since phase 03 (`NOTIFY_SWEEP_SECONDS` missing), so every
  spec using it, including the profiles e2e spec, failed before it reached a test. Fixed it and added the follow vars.
- `notifications.id` is a random uuid. Two notifications saved in the same millisecond have no defined
  order, and the test was flaky until it stopped ordering by id. The oldest-first save order is now
  asserted on the drafts sent.
- `lanes.module.spec.ts` boots `AppModule` against a hard-coded `localhost:5432`. I verified it through a
  temporary copy pointed at the test DB (7 lanes, then 6 with `FOLLOW_POLL_MINUTES=0`), then deleted the copy.
- Code review findings, all fixed:
  - Nothing tested the off switch. Without the null check, `idleDelayMs = 0` would re-poll every channel
    back to back on enumerate's cookie.
  - `staleAfterMs = poll + 30 min` would raise a false stale alert past roughly 300 channels or with a
    large gap. `LaneRunner` gained a protected `markAlive()`, which the lane calls after each channel.
    The window is now poll + gap + 5 min, whatever the channel count.
  - A NUL in a caption would fail one save on every poll and pin the watermark. It is now stripped.
  - An empty channel never got a baseline, so its first video was swallowed. It now starts from now.
  - `src/notifications` is now in the ESLint `no-restricted-imports` lanes override.
  
  Hand mutations (drop the null check, put a null in LANES, drop markAlive, drop the NUL strip, no
  empty-channel baseline) each turned a test red. The `phase-04.sh` mutation text was updated for the new LANES factory.

## Decisions
- The follow toggle extends PATCH /api/profiles as the plan says. The response always returns both switches.
- If the user resets follow during a poll, the CAS misses and the next poll re-baselines. Notifications
  already saved in that poll stay. That is harmless.
- Accepted: more than FOLLOW_PAGE_SIZE new videos in one interval only notifies the ones on page 1.

## Next steps
Phase 05 (web) uses `ChannelItem.followed` and `PATCH /api/profiles/:id { followed }`. Criterion 8 (a real
channel on the local stack) is in phase 06. The 3 known `compose-constraints` failures are unchanged.
Not committed (the controller owns commits).

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
