---
phase: 6
title: "Phase 6: Worker loop and host process"
status: done
priority: P2
effort: "0.5d"
dependencies: [2, 4, 5]
---

# Phase 6: Worker loop and host process

## Goal

Add `outfit-worker`, a host process under pm2 that claims outfit jobs from the downloader, runs the phase 3 step function for the job's kind, and posts the result. It is a thin driver with no workflow logic.

## Context

- Model: `services/product-match/src/product_match/worker.py`. It polls `claim` every 5 s, runs one job at a time, posts the result with retries, holds a single-instance `fcntl` lock, and finishes the job in hand on SIGTERM. It reads its settings from `docker compose config` (`compose_env`) so no secret is copied into a file or into pm2 state.
- pm2 entries: `ecosystem.config.cjs` (`reup-product-match-worker` around line 97, `kill_timeout` matched to the lease).
- Host env helper: `scripts/lib/host-voice-env.mjs`, with tests in `scripts/tests/host-voice-worker.test.mjs`.
- `scripts/start-all.sh` starts the host workers.

## Files to Create / Modify

- Create: `services/localization/src/localization/outfit/worker.py`: loop, downloader client, signal handling, lock
- Create: `services/localization/src/localization/outfit/downloader_client.py`: `claim`, `input(index)`, `result(file, meta)`, `fail(error)`, `heartbeat`
- Modify: `services/localization/pyproject.toml`: console script `outfit-worker`
- Modify: `ecosystem.config.cjs`: `reup-outfit-worker` entry, `kill_timeout` long enough to post a finished job
- Modify: `scripts/start-all.sh` if host workers are listed there
- Modify: `.env.example`: `OUTFIT_IMAGE_PROVIDER`, `OUTFIT_VIDEO_PROVIDER` (`MUSE2API_API_KEY` is added in phase 4)
- Create: `services/localization/tests/outfit/test_worker.py`

## Behaviour

1. Claim. On `{ job: null }`, sleep 5 s.
2. Download the job's inputs through `GET /internal/outfit-jobs/:id/inputs/:index` into a per-job temp folder.
3. Dispatch on `kind`:
   - `image`: `run_image` with the provider named in `job.provider`.
   - `video`: `run_video` with the provider; `on_progress` sends `heartbeat` at most once a minute.
   - `frame`: `run_frame` with the user's cut time (in a thread). ~~The meta includes the timestamp of the frame actually taken.~~ Not done: the phase 2 meta is strict and the concat takes the same cut time.
   - `concat`: `run_concat` (in a thread).
4. Post the file and meta. A Permanent error posts `{ error }` and the job fails. A Transient error also posts `{ error }`; the downloader decides whether attempts remain. A 409 (stale claim) drops the result and logs it.
5. Delete the temp folder every time, success or failure.
6. Run one job at a time. Video jobs take minutes, and muse accounts have per-account limits. A concurrency setting can come later.

All settings come from `docker compose config`, the way the product-match worker's `compose_env` reads them: the downloader's `API_KEY` and URL from the `nest` service, and muse2api's `MUSE2API_API_KEY` from the `muse2api` service, with `MUSE2API_BASE_URL` built from its published loopback port. No key is written into `ecosystem.config.cjs`, a file or pm2's saved state, and the user exports nothing by hand.

## Tasks & Steps

1. Read `product_match/worker.py` in full and reuse its structure: `compose_env`, `single_instance`, signal handling and result retries. Extract shared helpers only if the copy grows beyond a few small functions.
2. Write the downloader client and the loop.
3. Add the console script, the pm2 entry and the env keys.
4. Tests against a fake downloader built on `httpx.MockTransport` that keeps real claim state: it hands out one job, rejects a result under an old claim with 409, and checks that inputs are fetched under the claim. Cases:
   - an image job end to end;
   - a video job sends heartbeats while the provider polls (use a provider double that takes several progress steps);
   - a Permanent provider error posts `{ error }`;
   - a stale claim is dropped without a crash;
   - SIGTERM in the middle of a job finishes and posts it before exiting;
   - the temp folder is gone after success and after failure (assert on disk).

## Verification

- `cd services/localization && uv run pytest tests/outfit/test_worker.py -q`
- `node --test scripts/tests/host-voice-worker.test.mjs` if the host env helper changed
- `pm2 start ecosystem.config.cjs --only reup-outfit-worker`, then `pm2 logs reup-outfit-worker` shows it polling. Stop it afterwards.

## Success Criteria

- The worker runs a job of every kind against the fake downloader, and the failure cases above pass.
- A worker killed mid-job leaves the job to be reclaimed after the lease. The phase 2 e2e spec covers the downloader side.

## Todo

- [x] `outfit/downloader_client.py`: `claim`, `input`, `heartbeat`, `result`, `fail`
- [x] `outfit/worker.py`: loop, lease renewal, in-process retry of Transient errors, signal handling, lock, settings from `docker compose --profile outfit config`
- [x] Console script `outfit-worker` (`pyproject.toml`), pm2 entry `reup-outfit-worker`, opt-in start in `scripts/start-all.sh`
- [x] `.env.example` and the `nest` compose env: `OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER`
- [x] Tests `tests/outfit/test_worker.py` with the double `tests/outfit/downloader_double.py` (32 tests); `scripts/tests/start-all-voice.test.sh` case 3b
- [x] Live: pm2 start against the lite stack polls (nest there predates phase 2, so claim answers 404), a second instance is refused by the lock, SIGINT stops it cleanly; app deleted again
- [x] Code review, findings fixed (see notes)
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

Where the code differs from, or adds to, the text above (phases 7 and 8):
- **Transient errors are retried in the worker**, not by the downloader: its error route (`failJob`) fails the job at once, so "the downloader decides whether attempts remain" was not true. A Transient provider error is tried again under the same claim, up to 3 tries, 30 s apart (a rate limit waits its `Retry-After`; one over 120 s fails the job with the provider's message instead of holding the single worker). Permanent errors, including failed or cancelled provider tasks (`upstream_error`, `internal_error`, a gateway restart), are never tried again. After a stop signal a Transient error is posted, not retried.
- **A paid task is never resubmitted automatically** (the user's rule: only Regenerate spends muse.ai credit again). Once `POST /v1/videos` has answered a task id, `Muse2ApiProvider` raises nothing Transient: a task not ready by `MUSE2API_VIDEO_TIMEOUT_SECONDS` (20 min) is logged and the same task id is still polled, the lease renewed from `on_progress`, up to `MUSE2API_VIDEO_MAX_WAIT_SECONDS` (60 min), then the job fails with "video task <id> was not ready ...; not submitted again". A failed task with a retryable code (`interrupted`, `upstream_glitch`, `upstream_timeout`, `no_account_available`, quota) and a result download that keeps failing are Permanent too, with the task id. An image edit answered with a URL is never edited again; its download is retried for up to `MUSE2API_IMAGE_DOWNLOAD_SECONDS` (300 s, fetching is free), then the job fails. Errors before a task id exists (submit 5xx, refused connection, rate limit) are still retried here.
- **A reclaimed job resumes its paid task** (2026-12-03). Right after `POST /v1/videos` answers, the worker stores the task id with the downloader (`POST /internal/outfit-jobs/<id>/provider-task`, before the first poll). A job handed out again after its lease (worker killed mid-poll, result undeliverable) comes back with `provider_task_id`, and the worker calls `resume(task_id)`: one submit in all. A report the downloader could not take (5xx, unreachable, or a 404: a downloader without the route answers 404 too, so the heartbeat decides whether the job is gone) is kept, sent again with every lease renewal and once more before the result is posted; one still unsent when the job is left to its lease is remembered by the process, which resumes it (and stores it) when it claims the job again. A 409 stops the poll as a cancel does; a 400 (id refused) is logged as an error and not resent. Left open: a worker killed between the gateway's answer and a stored report still leads to a second submit on reclaim, and a sync image edit has no task id, so a worker killed during an edit pays again on reclaim.
- **Lease.** Renewed at most once a minute, by a background task for the whole job (an image edit can take 600 s, a concat 900 s) and from the video provider's progress callback. A 409 or 404 marks the job gone: the next progress call raises, so the video poll stops, and nothing is posted.
- **Downloader trouble** (unreachable input, a result answered 5xx three times, no answer to a result) leaves the job to its lease, so it is handed out again (3 attempts in all). A result is sent again only after a refused connection or a 5xx, never after a read timeout. A result refused with 400/413 is replaced by an error post, so the job ends instead of paying for another generation. A 404 input fails the job.
- **Providers by name.** The worker builds the provider each job names (`job.provider`, the project's choice) on first use. At start it builds the two defaults new projects use, read from `nest`'s `OUTFIT_DEFAULT_IMAGE_PROVIDER` / `OUTFIT_DEFAULT_VIDEO_PROVIDER` (the downloader's names from phase 2, now passed to `nest` by compose; the phase text's `OUTFIT_IMAGE_PROVIDER` would have been a second name for the same choice). An unknown name fails that job, not the worker.
- **Settings.** `MUSE2API_API_KEY` from the `muse2api` service and `MUSE2API_BASE_URL` from its 127.0.0.1 port (both need `--profile outfit`); the same names in the process environment win. An empty key, or no muse2api service in the config, stops the start with what to fix. Lite stack: start it through `scripts/lite.sh` so `COMPOSE_FILE` is set.
- **Image size.** An image job carries no size; the worker sends `720x1280`.
- **Signals.** First SIGTERM/SIGINT: finish and post the job in hand, claim nothing more. Second: `os._exit` at once (an ffmpeg thread would otherwise hold `asyncio.run` for minutes); the lease runs out. pm2 `kill_timeout` is 30 minutes (the lease).
- **Temp folders** (`outfit-job-*` in `$TMPDIR`) are removed after every job; folders left by a killed worker are swept at the next start (the lock guarantees no other owner).
- **start-all.sh** adds `reup-outfit-worker` only when `.env` sets `MUSE2API_API_KEY` (read through `--profile outfit`). It does not start the muse2api container (phase 4: targeted `up` only). It does not wait for the outfit worker to report ready, and removing the key later does not stop a running worker (both left as they are).

## Results

- After the no-resubmit change: `uv run pytest tests/outfit -q`: 107 passed; ruff check and format clean.
- `cd services/localization && uv run pytest tests/outfit -q`: 97 passed (32 in `test_worker.py`). `ruff check` and `ruff format --check`: clean.
- `bash scripts/tests/start-all-voice.test.sh`: pass.
- `pnpm exec jest test/compose-constraints.spec.ts` (downloader): 46 passed, 3 failed: the pre-existing allowlist drift in localization services recorded in phase 4, unchanged.
- Wider runs, unrelated and pre-existing: `tests/architecture/test_workflow_imports.py`, `tests/test_secret_canary.py[synthesize-timeout]`.

## Results (2026-12-03, resume paid task)

- `uv run pytest tests/outfit -q`: 138 passed; ruff check and format clean.
