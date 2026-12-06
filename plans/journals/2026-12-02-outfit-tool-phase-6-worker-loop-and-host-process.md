---
title: "Outfit tool phase 6: worker loop and host process"
date: 2026-12-02
summary: "The outfit-worker host process: claims outfit jobs, runs the step functions, posts results under the claim, retries Transient provider errors itself because the downloader's error route ends the job; review found an unbounded rate-limit wait and a second Ctrl-C that hung on the ffmpeg thread."
---

# Outfit tool phase 6: worker loop and host process

## What happened
Implemented phase 6 of `plans/261202-1414-dance-outfit-change-tool/`:
- `services/localization/src/localization/outfit/downloader_client.py` (`claim`, `input`, `heartbeat`, `result`, `fail`) and `outfit/worker.py` (loop, lease renewal, retries, signals, lock, settings, temp-folder sweep). Console script `outfit-worker`.
- `ecosystem.config.cjs`: `reup-outfit-worker` (`kill_timeout` 30 min, the lease). `scripts/start-all.sh`: started only when `.env` sets `MUSE2API_API_KEY`; listed in stop and status. `docker-compose.yml`: `nest` now gets `OUTFIT_DEFAULT_IMAGE_PROVIDER` / `OUTFIT_DEFAULT_VIDEO_PROVIDER`; `.env.example` documents them.
- Tests: `tests/outfit/test_worker.py` (32) against `tests/outfit/downloader_double.py`, a MockTransport downloader that keeps real claim state and a strict meta schema, with the real `Muse2ApiProvider` against the phase 3 muse2api double, and real ffmpeg clips for frame and concat jobs. `start-all-voice.test.sh` case 3b.
- Wording fix asked for by the user: the 1e-6 frame tolerance is no longer described as "for float4" (`steps.py` docstring, phase 3 notes).

## Decisions
- **The user's cut time goes to both `run_frame` and `run_concat`; the frame's own time is not in the meta** (the phase text said to add it; the phase 2 schema is strict and would answer 400). Both blocking steps run through `asyncio.to_thread`.
- **Transient errors are retried in the worker.** The phase text said the downloader decides whether attempts remain, but `failJob` fails the job outright. So a Transient error is tried again under the same claim (3 tries, 30 s apart), and only then posted. Permanent errors, including failed or cancelled provider tasks, never are (the user's decision).
- **A lease renewer runs for the whole job**, not only during the video poll: an image edit can take 600 s and three tries would outlive the 30-minute lease. The video progress callback also renews, and raises once a renewal answers 409/404, which stops the poll.
- **One name for the provider setting.** The phase text named `OUTFIT_IMAGE_PROVIDER`; phase 2 already had `OUTFIT_DEFAULT_*_PROVIDER` in the downloader, but compose never passed them to `nest`. Now compose passes them, and the worker reads the same values to build (and check) the default providers at start. A job still runs with the provider it names.
- **The outfit worker is opt-in in `start-all.sh`**, keyed on `MUSE2API_API_KEY`, so a stack without the outfit tool does not get a crash-looping worker. The muse2api container stays a targeted `up`, as phase 4 decided.

## Review (code-reviewer subagent) and fixes
- **Medium, fixed:** a rate limit waited its `Retry-After` with no cap while the lease was kept alive, so one 429 could park the only worker for a day. Waits over 120 s now fail the job with the provider's message.
- **Medium, fixed:** a second Ctrl-C restored Python's default handler, and `asyncio.run` then waited up to 300 s for the ffmpeg thread. The second signal now calls `os._exit`. A subprocess test sends two SIGINTs while a thread sleeps.
- **Medium, fixed:** a non-transport error while fetching inputs (a full disk) ended the process. Now the job is left to its lease, and a failed renewer task cannot raise from `finally`.
- **Medium, fixed:** the double could not fail the way a downloader can. It now has a fault hook. New tests cover a 413 on the result (it becomes an error post), three posts after a 503, one post after a read timeout, a resend after a refused connection (the file is sent from its start), a claim lost before the inputs, and long and short rate limits.
- **Low, fixed:** temp folders left by a killed worker are swept at start. A shell assertion that could not fail was removed.
- **Low, left:** `start-all.sh` does not wait for the outfit worker to report ready, and removing the key does not stop a running worker.
- **Open, under the accepted retry rule:** a video that is not ready by the 20-minute deadline is Transient, so a retry submits and pays for a second task while the first may still finish upstream. Polling the same task id again would avoid that. It needs the user's call; it is rare (the spike's video took 61 s).
- **Fixed after review, the user's call:** a paid task is never resubmitted by the worker. Once a video task id exists the provider raises nothing Transient: the 20-minute deadline only logs, the same task is polled (lease renewed) up to a 60-minute cap (`MUSE2API_VIDEO_MAX_WAIT_SECONDS`), then the job fails naming the task id. Failed tasks with retryable codes and an exhausted download became Permanent with the task id; an image edit answered by URL whose download fails is not edited again. Submit-time errors are still retried. Tests first in `test_muse2api.py` and `test_worker.py` (97 to 107 cases): 13 were red before the change, each asserting one submit; one guard that a submit refused before any task id is still retried was green before and after. Still open: a job reclaimed after its lease starts over and submits again (the downloader keeps no task id).

## Lesson
The first SIGTERM test passed for the wrong reason, then failed for a test reason. Every MockTransport call completes without yielding to the selector, so the signal was not handled until the loop next slept, and by then a second job had already run. A real gateway call takes time. Making the double's handler async with a short sleep made the test show what the worker does over a network.

## Results
- `uv run pytest tests/outfit -q`: 97 passed. `ruff check` and `ruff format --check`: clean. `start-all-voice.test.sh`: pass. Downloader `compose-constraints.spec.ts`: 46 passed, 3 failed. The 3 failures are the allowlist drift recorded in phase 4, not new.
- Live: started under pm2 against the lite stack. It polled, and the claim answered 404 because the running `nest` image predates phase 2. A second manual run was refused by the lock, and a SIGINT stopped the worker cleanly. The pm2 app was deleted again. No provider call was made.

## Next steps
- Phase 7 (the tab) and phase 8 need `nest` rebuilt with the phase 2 code, and the outfit migration applied, before a real job can be claimed.
- Mutation check deferred to the end of the plan.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
