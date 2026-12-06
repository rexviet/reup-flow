---
title: "Web: notifications card, notifications page and follow switch"
date: 2026-12-06
summary: "Phase 05: NotificationsCard replaces AttentionList, #/notifications with cursor paging, Follow switch and job retry in ChannelsPanel; review caught a double-subtracted count on older pages and a gap after a burst"
---

# Web: notifications card, notifications page and follow switch

## What happened
Phase 05 of plan 261206-0932-notifications-and-channel-follow (worktree follow-notify), web only.
- `api/client.ts`: `getNotifications({ limit, before })` (the backend's cursor param is `before`, not `cursor`),
  `markNotificationRead`, `markAllNotificationsRead(asOf)`, `setFollowed`. `getAttention` and the
  `AttentionResponse`/`BlockedJobItem` types are gone (no web caller left). The server route stays for the sweep.
  `ChannelItem.followed` added.
- New `src/notifications/`: `useNotifications(pageSize)` (first page on the 3 s poll, paused when the tab is hidden,
  older pages by cursor, optimistic reads, mark-all), `open-notification.ts`, `NotificationRow`, `NotificationsCard`
  (10 rows, exports `NotificationsBody`), `NotificationsPage` (50 per "Tải thêm"), and `fake-notifications-server.ts`.
- `App.tsx`: `#/notifications` and `#/?channel=<sec_user_id>` -> `{ page: 'dashboard', channel }`. `AppShell` has a
  "Thông báo" entry with a new `bell` icon.
- `DashboardPage`: `NotificationsCard` replaces `AttentionList` (deleted), along with the blocked-job retry state.
  `ChannelsPanel` has a "Follow" switch, "Thử lại job" for a channel whose latest job is `blocked` or `failed`, and it
  scrolls to and highlights the route's channel once per visit (`aria-current`).
- Tests go through a fake `fetch` server that keeps state and follows the backend rules: a keyset cursor with ties,
  read-all capped at `as_of` and the server clock, strict bodies, and Nest-shaped non-2xx answers or a rejected
  network call on demand. The new tests in client, card, page, ChannelsPanel, App and AppShell went red first.
  Result: 310/310 in the web suite, plus lint and build.

## Surprises
- Review (code-reviewer subagent) reproduced two real bugs, both on `#/notifications` only:
  - H1: an optimistic read was subtracted from `unread_count` until "the item says read". Older pages are never
    polled, so after the next poll the read came off twice (59 became 58). Now each read keeps the server's
    `read_at` from the POST answer. It counts as pending while the call is in flight, or while
    `read_at >= as_of` of the count. Using `>` failed when the read landed in the same millisecond as `as_of`.
  - H2: more new notifications than one page between two polls (a hidden tab, failed polls, the first sweep after
    deploy) left a gap that "Tải thêm" could not fill. If the last row of the first page is not among the kept rows,
    the kept pages are dropped and paging restarts from the first page.
- M1: a navigation that happened before the read was stored unmounted the list, so a failed read showed no error.
  Video and channel targets now navigate only after the read is stored. If it fails, the row stays with an
  `ActionNotice`. External targets still call `window.open` synchronously in the click.
- L1 to L4 were fixed too: the highlight scrolls again on a repeat visit, the scroll-once test now proves the
  guard, external rows tell screen readers "mở ở tab mới", and a non-https external URL is neither opened nor
  marked read.
- Three hand mutations (no gap reset, no head merge, ack-blind pending) each turned a test red.
- ESLint lists DOM globals by hand, so I added `HTMLLIElement` to `eslint.config.js`. In the fake server I used
  `window.btoa`/`window.atob` and `Parameters<typeof fetch>[0]`.

## Decisions
- Accepted (M2): rows on older pages are not refreshed, so a later resolve or read from elsewhere shows only after a
  reload or mark-all.
- Accepted: "Thử lại job" is not offered for `cancelled`, because the admin chose that.
- Reported, backend (out of scope): `list` and `unreadSummary` run as two statements. A row inserted between them
  can have `created_at <= as_of` without being in the list, so read-all could mark one row the user never saw.
  Phase 02 already accepted the count being off by one. This is the read-all side of the same gap.

## Next steps
Phase 06: docs, plus the manual browser check of criteria 1 to 4 on the lite stack. That check was not done here,
because the only backend with data is the lite stack (Supabase, real data). Not committed: the controller owns commits.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
