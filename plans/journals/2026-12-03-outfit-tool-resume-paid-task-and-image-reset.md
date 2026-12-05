---
title: "Outfit tool: a reclaimed job resumes its paid task; image downloads retried; an image accept resets later outfits"
date: 2026-12-03
summary: "Closes the last automatic resubmit: the worker stores the muse.ai task id with the downloader right after submit, and a job claimed again resumes that task. A paid image edit's download is retried instead of failing. Accepting a different image on outfit k now resets the later outfits, as a video does."
---

# Outfit tool: resume a paid task, retry image downloads, image accept resets later outfits

## What happened
Three changes on `plans/261202-1414-dance-outfit-change-tool/`, all test first (each new test was red before its fix):

1. **Reclaim resumes, never resubmits.** Phase 6 left one hole in the user's rule (only Regenerate spends muse.ai credit): a worker killed mid-poll, or one whose result never reached the downloader, left the job to its lease, and the next claim submitted a new paid task.
   - Downloader: `outfit_jobs.provider_task_id` (edited into `261202-outfit-projects.sql` in place, never applied to a real DB; CHECK `outfit_jobs_provider_task_check`: video only, `^[A-Za-z0-9._:-]{1,200}$`), Drizzle, migration spec, `migration-evidence.sql`. New route `POST /internal/outfit-jobs/:id/provider-task` `{ claim, task_id }`: one statement, current claim only, video only, never over a different id. The claim answer carries `provider_task_id`.
   - Worker: `VideoProvider.from_first_frame(on_submitted=)` reports the id before the first poll; `VideoProvider.resume(task_id)` polls the existing task and downloads it, submitting nothing, every failure Permanent with the task id. `run_video(task_id=, on_submitted=)` picks one. The lease object sends the id and, if the downloader could not take it, sends it again with every renewal; a 409/404 stops the poll.
2. **Image download retry.** An edit answered with a URL is paid for; the previous change failed the job on the first dropped download. Now the same URL is fetched again every poll interval for up to `MUSE2API_IMAGE_DOWNLOAD_SECONDS` (300 s), through the same `_download_until` helper the video download uses. The edit is never sent again.
3. **Image accept resets later outfits** (the user's answer to the phase 7 open question). `accept` of a different image on outfit k now also runs `resetAfter`, as a video accept does. Fake server, reset preview (`previewAccept`) and the confirm dialog follow.

## Tests
- Worker (`test_worker.py`): kill a worker mid-poll (cancel its step once the task was polled), let the lease run out, claim with a fresh worker: done, `attempts == 2`, exactly one `POST /v1/videos`, only that task polled. Same for a result the downloader answered 503 three times. A resumed task that failed upstream fails the job without a submit. A report refused once is sent again with the lease. A report answered 409 (job cancelled at submit) stops the poll. Image: download dropped once, then served: one edit, job done.
- Provider (`test_muse2api.py`): the id is reported before any poll; resume polls only that task; resume of a finished task downloads at once; retryable failure codes, an unknown task (404) and the cap are Permanent with the id; dropped polls during a resume are survived.
- Downloader e2e: stored under the current claim and handed out again after the lease; refused (409, nothing stored) from a stale claim, an unclaimed job, a cancelled job, a non-video job, or over another id; body validated; API key needed. Downstream reset: an image accept on outfit 0 clears outfits 1 and 2 and cancels outfit 1's open video job.
- Web: the confirm dialog for a different image lists outfit 1's video, cut and frame, outfit 2's everything, outfit 3's image and the open job it cancels; cancel sends nothing; the notice after accepting matches the server's answer.
- `migration-evidence.sql` canary: a wrong constraint name there turns `apply-migrations.test.sh` red (exit 3); restored.

## Review (code-reviewer subagent) and fixes
Each fix test first (11 new tests, red before):
- **High, fixed:** `record_task` took a 404 as "job gone". A downloader that predates the route answers Nest's own 404, so every video job would have been dropped after paying, and paid for again on each of 3 reclaims. A 404 now keeps the id for resending; the heartbeat (a route as old as the claim) decides whether the job is gone.
- **High, fixed:** an id the downloader never took was lost when the job's handler ended, so the same process paid again on its next claim. Now it is sent once more before the result, and a still-unsent id is kept per job in the process (the single-instance lock makes that safe), resumed and stored under the new claim.
- **High, fixed (older code, same rule):** an edit or video submit that timed out or lost its connection after the request was sent was Transient, so the worker's retry could pay twice. Now Permanent, "outcome unknown"; only a request that never connected is retried.
- **Medium, fixed:** a task id outside the downloader's pattern is refused by the provider right after submit (Permanent, no resubmit); a 400 from the report is logged and not resent forever. A resume that cannot reach the gateway still calls the progress callback, so a cancel stops it. The downloader double now refuses non-video and malformed ids and keeps an expired job `running` under its old claim until the next claim, as the real service does.
- **Medium, answered:** the column was edited into `261202-outfit-projects.sql` itself; that migration has never been applied to any database.
- **Low, left:** a job failed after 3 expired leases does not name its task id; two 409 messages of the route can read wrong under a race (status still right); a resumed task gets a fresh 60-minute cap per attempt.

## Decisions
- **A dedicated route, not the heartbeat.** The heartbeat is time-gated and its body is strict; a separate `{ claim, task_id }` route keeps both schemas strict and lets the report go out at once.
- **Never overwrite a stored task id.** One claim submits at most once, so a second id under the same claim means a bug; refusing it keeps the record of the first paid task.
- **The id stays after the job ends**, as history of which paid task a variant came from.
- **A failed report does not stop the job.** The task is paid for; stopping would waste it. The id is resent with every lease renewal until it is stored.

## Left open
- A worker killed (not just stalled) between muse2api's answer and a stored report still leads to a second submit on reclaim.
- Image edits are synchronous: no task id exists, so a worker killed during an edit pays again on reclaim. muse2api has an async image mode; switching to it is a separate change.
- A resumed task gets a fresh 60-minute cap per attempt (at most about 3 hours over 3 attempts).


## Results
- Worker `pytest tests/outfit`: 138 passed (107 before), ruff clean.
- Downloader jest (outfit e2e, outfit migration, schema drift) against local Postgres 5433: 109 passed; `apply-migrations.test.sh` PASS; lint and tsc clean. Backup first: `backups/reup-local-5433-261203-0750-before-outfit-task-id.dump`; Postgres stopped after.
- Web: vitest 248 passed, tsc, eslint, build clean.
- No muse.ai call was made.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
