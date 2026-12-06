---
title: "Notifications under LOCALIZATION_SUB_TRACK: step mapping and the step of parallel activities"
date: 2026-12-06
summary: "Sub-track activities were unmapped and the localizing step followed the newest activity; now mapped and taken from the video's own path. Notifications proven stable with the flag off and on"
---

# Notifications under LOCALIZATION_SUB_TRACK: step mapping and the step of parallel activities

## What happened
After rebasing follow-notify onto main (which added `LOCALIZATION_SUB_TRACK`), I traced every path from the flag to the
notifications plan (plans/261206-0932-notifications-and-channel-follow).

- Flag on, `review_project` runs start `read_source_subtitles` and `translate_subtitles` beside the voice, and use
  `build_review_project_v2`. `stepOf` (src/workspace/workspace.steps.ts) mapped none of them. Upstream also added
  `detect_watermarks` and `revoice_*_batch`/`_cue`. The guard test `workspace.steps.spec.ts` was already red on main.
  Its regex `[a-z_]+` would also have missed `build_review_project_v2` because of the digit.
- `computeStage` picked the step of the newest pending activity. A sub activity started after the voice therefore
  flipped the card's step (dub -> translate/unknown -> dub).
- Notifications were never affected. `retrying`/`stuck` keys use the activity name (`reason.step = p.name`), not the
  stage step. Each parallel activity gets its own stable key. A sub failure is raised by `_raise_sub_failure` as an
  ActivityError, `_record_failure` writes run `failed`, and the dashboard shows `run_failed`. Sub flags make the run
  `needs_human`. `dirty`/`mismatch` come from review_status (voice cues only). Desk drafts live in localStorage only.
  Channel follow does not touch localization.

## Changes
- `stepOf`: added the 7 names. The guard regex now accepts digits.
- `dashboard.stage.ts`: `stepNow` takes the furthest step of the video's own path. It ignores work running beside it
  (`voice_rate`, `read_source_subtitles`, `translate_subtitles`) unless only that work is pending.
- New `test/dashboard/attention.notifier.sub-track.spec.ts`: real DashboardService, repository and notifications on a
  scratch DB, with fake Temporal replaying activity timelines (flag off / on / sub fails). It proves each real
  reason makes exactly one notification, open keys equal the current reasons at every sweep, and they resolve.
  Mutations (attention only on the first pending activity; PER_STEP emptied) turn it red.
- `scripts/tests/apply-migrations.test.sh`: upstream's count (22) was stale. Now 26, with downs and ledger deletes
  for the three 261206-collection migrations. Run green on an isolated compose Postgres (COMPOSE_FILE override,
  tmpfs, own `localization` role); the generated backups were deleted.

## Surprise
The code review found a flag-off regression in my first version, which used plain "furthest step". `voice_rate`
(dub) starts with `ingest` and can still be pending, on the 2-slot tts queue with up to 8 attempts, while
`transcribe`/`detect_subtitles` run. That showed `dub` during preparation. The newest-activity rule had got this
right by luck. Treating `voice_rate` and the sub activities as "beside" work fixed it. Tests now cover it, and also
`translate_subtitles` beside `complete_transcript`/`detect_singing`/`transcribe`, where the sub runs ahead of the voice.

## Results
Downloader touched area: 31 suites, 703/703 green. Web notifications/dashboard/App/AppShell/client: 201/201. tsc and
eslint clean. compose-constraints.spec.ts still has the same 3 known failures. `dashboard.controller.spec.ts` failed
once under parallel load ("date-only to") and passed 10/10 in isolation. The file is untouched. lanes.module.spec
needs a DB at localhost:5432 and was not run.

## Next steps
- workspace.catalog.ts (office desks) still sends the sub activities to the unknown agent. That is out of this plan's scope.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
