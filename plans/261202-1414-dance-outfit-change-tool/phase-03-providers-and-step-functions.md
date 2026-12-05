---
phase: 3
title: "Phase 3: Providers and step functions"
status: done
priority: P2
effort: "1d"
dependencies: []
---

# Phase 3: Providers and step functions

## Goal

Build the provider abstraction (`ImageProvider`, `VideoProvider`, a registry), the `Muse2ApiProvider`, and four pure step functions (`image`, `video`, `frame`, `concat`) that a claim loop now, or a Temporal activity later, can call unchanged.

## Context

- Provider pattern to follow: `services/localization/src/localization/providers/base.py` (`Protocol` classes, `OpenAICompatClient` with bearer auth, timeouts and Transient/Permanent error classification) and `providers/registry.py` (`build_providers`).
- `providers/base.py` has local-only connection tuning for VoiceStudio (1 s connect timeout, 5 retries). **Do not copy that to muse2api.** It is a normal HTTP server.
- ffmpeg helper: `services/localization/src/localization/activities/ffmpeg.py` (`run_ffmpeg`, around line 139).
- muse2api contract (read from its source, commit `efc06dd`):
  - `POST /v1/images/edits`: multipart, fields `image[]` (ordered files, at most 4; this feature sends 2 or 3), `prompt`, optional `model` (`muse-image`), `n`, `size`, `response_format` (`url` or `b64_json`). Answers `{ data: [{ url | b64_json }] }`. A `mask` is rejected. It also accepts `async` and then answers a task polled at `GET /v1/images/generations/{id}`.
  - `POST /v1/videos`: JSON `{ prompt, model?: "muse-video", image: <data URI or URL>, size?, duration? }`. Answers a task `{ id, status, progress, result, error }`.
  - `GET /v1/videos/{id}`: the same task view. `result` is `{ url, mime, width, height }` when done.
  - Media URLs are `GET /v1/media/{name}` on the gateway and need the same bearer key.
  - Errors use the OpenAI error body. An expired muse session maps to an auth error, quota to a quota error.

## Files to Create / Modify

- Create: `services/localization/src/localization/outfit/__init__.py`
- Create: `services/localization/src/localization/outfit/providers.py`: `InputImage`, `GeneratedMedia`, the `ImageProvider` and `VideoProvider` protocols
- Create: `services/localization/src/localization/outfit/muse2api.py`: `Muse2ApiProvider` implementing both
- Create: `services/localization/src/localization/outfit/registry.py`: `build_image_provider(name, settings)` and `build_video_provider(name, settings)`. `muse2api` is registered; an unknown name raises at start.
- Create: `services/localization/src/localization/outfit/steps.py`: `run_image`, `run_video`, `run_frame`, `run_concat`
- Create: `services/localization/src/localization/outfit/settings.py`: `MUSE2API_BASE_URL`, `MUSE2API_API_KEY`, timeouts
- Create: `services/localization/tests/outfit/test_muse2api.py`, `test_steps.py`, `test_registry.py`

## Interfaces

```python
@dataclass(frozen=True)
class InputImage:
    data: bytes
    mime: str

@dataclass(frozen=True)
class GeneratedMedia:
    data: bytes
    mime: str
    width: int | None = None
    height: int | None = None
    duration: float | None = None

class ImageProvider(Protocol):
    async def edit(self, images: Sequence[InputImage], prompt: str, *, size: str) -> GeneratedMedia: ...

class VideoProvider(Protocol):
    async def from_first_frame(self, frame: InputImage, prompt: str, *, seconds: int, size: str,
                               on_progress: Callable[[float], Awaitable[None]] | None = None) -> GeneratedMedia: ...
```

`on_progress` is how the worker loop sends heartbeats during the long poll. Under Temporal it becomes an activity heartbeat.

## Step functions

Each takes bytes or paths plus parameters, returns a `GeneratedMedia` or an output path, and knows nothing about claims, HTTP to the downloader or the database.

- `run_image(provider, inputs, prompt, size)`: calls `provider.edit`. Checks the output is a decodable image.
- `run_video(provider, frame, prompt, seconds, size, on_progress)`: calls the provider, then runs ffprobe on the bytes to record the real duration, width, height and fps. It does not trust what the provider says.
- `run_frame(video_path, seconds, out_path)`: ffmpeg extracts the frame **at or just before** `seconds`, as PNG at full resolution (`-ss` after `-i` so it is frame-accurate). Returns the timestamp of the frame actually taken, so the concat trims at the same frame.
- `run_concat(clips, transition, out_path)`: normalises every clip to 24 fps, the first clip's size and yuv420p; trims clip k to `[0, cut_k]`, and the last clip is trimmed only if it has a cut. `cut` joins with `concat`; `flash` uses `xfade=transition=fadewhite:duration=0.25` with offsets computed from the trimmed durations. Adds a silent stereo AAC track, as in the hand-made version. `-movflags +faststart`.

## Tasks & Steps

1. Write `providers.py` and `registry.py`.
2. Write `Muse2ApiProvider` on top of `OpenAICompatClient`:
   - Image edit: send the files in order as `image[]`, with `response_format=b64_json` so there is no second download. If the gateway ignores it and returns a URL, download that URL with the bearer key.
   - Video: send the frame as a data URI, poll `GET /v1/videos/{id}` every 5 s until `succeeded`/`completed` or `failed`, with an overall timeout (default 20 minutes, below the 30-minute lease). Download `result.url` with the bearer key.
   - Map errors: 401/403 means Permanent (the session is dead, fix the account); 429 and quota mean Transient with a long back-off; a task `failed` means Permanent with the gateway's message; a missing `result.url` on a finished task means Permanent; timeout means Transient.
3. Write the step functions.
4. Tests:
   - Provider tests against an `httpx.MockTransport` double that **behaves like muse2api**: answers 401 on a bad key, runs a task through `queued` → `in_progress` → `completed` over several polls, can end a task in `failed` with an error body, can never finish (to hit the timeout), can return `completed` without `result.url`, and serves media only with the bearer key. Assert the multipart order of `image[]` from the request body, not from a call spy.
   - Step tests on real tiny media generated with ffmpeg in the test (two 2-second 720x1280 colour clips with a burned-in frame counter): `run_frame` returns the frame at the requested time (check its pixel colour or counter), and `run_concat` produces the expected duration in both modes (sum of trims; minus 0.25 s per join for `flash`), 24 fps, an audio stream, and a size equal to the first clip's.
   - Registry: an unknown provider name fails at build time.

## Verification

- `cd services/localization && uv run pytest tests/outfit -q` (use whatever runner the package already uses; check `pyproject.toml`)
- `uv run ruff check src/localization/outfit tests/outfit`

## Success Criteria

- The step functions do not import anything from the worker loop or the downloader client.
- The provider double can fail every way the plan lists, and each failure has a test that asserts the resulting error class.

## Todo

- [x] `outfit/providers.py` (`InputImage`, `GeneratedMedia` with an added `fps`, `ImageProvider`, `VideoProvider`, `RateLimited`), `settings.py` (`OutfitSettings`), `registry.py`
- [x] `Muse2ApiProvider` (`outfit/muse2api.py`)
- [x] `outfit/steps.py`: `run_image`, `run_video`, `run_frame`, `run_concat`
- [x] Tests `tests/outfit/test_muse2api.py`, `test_steps.py`, `test_registry.py` and the double `tests/outfit/muse2api_double.py` (65 tests)
- [x] Code review, findings fixed (see notes)
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

For phases 5 and 6. The provider was checked against muse2api's source at `efc06dd` (cloned read-only for the review, not added to the repo).

- **Real status names** are `queued`, `running`, `succeeded`, `failed`, `cancelled` (`services/tasks.py`), not `in_progress`/`completed`. The provider accepts both spellings; any other status is an `UnusableAnswer` rather than a silent 20-minute poll. Phase 5 should still record what it sees.
- **Media is public** in muse2api (`GET /v1/media/{name}` has no auth). The URL in an answer is built on muse2api's `public_base` (maybe a tunnel host or a path prefix), so the provider keeps only the `/v1/media/<name>` part and fetches it from `MUSE2API_BASE_URL`. The key never goes to another host. The double serves media publicly too.
- **`MUSE2API_BASE_URL`** is the gateway root, without `/v1`.
- **Errors are classified by muse2api's error code first, then the status**, because the status alone is ambiguous: a dead muse.ai session is a 502 `upstream_auth_failed` (Permanent, "import fresh cookies"), the same status as a 502 `upstream_glitch` (Transient). 401/403 are Permanent ("check MUSE2API_API_KEY"). 429 `rate_limited`/`upstream_quota_exhausted` raise `RateLimited` (a `TransientProviderError` with `retry_after_seconds`: the `Retry-After` header or `MUSE2API_RATE_LIMIT_BACKOFF_SECONDS`, default 15 min). 402 `insufficient_balance` (the key's own prepaid credit), `upstream_refused`, `invalid_request`, `not_found`, `not_implemented` are Permanent. Other 5xx and timeouts are Transient.
- **A failed task is Permanent.** `_task_error` still classifies the retryable codes (`upstream_quota_exhausted` as RateLimited; `upstream_timeout`, `upstream_glitch`, `no_account_available`, `interrupted`) as Transient, but since phase 6's no-resubmit change every error raised after a task id exists is turned into a `PermanentProviderError` naming the task id ("not submitted again: press Regenerate"): a retry would pay for a second task, and only the user's Regenerate may. The same holds for a resumed task (below). Only errors before a task id exists (submit 5xx, refused connection, 429 on submit) stay Transient. `cancelled`, `upstream_error` and `internal_error` are Permanent too.
- **Resume** (2026-12-03). `VideoProvider.from_first_frame` takes `on_submitted(task_id)`, called right after submit and before the first poll; the worker stores the id with the downloader. `VideoProvider.resume(task_id, on_progress=)` polls that task from its current state and downloads the video, submitting nothing; every failure is Permanent with the task id (an id the gateway no longer knows is a 404 `not_found`). `run_video(..., task_id=, on_submitted=)` picks one or the other. A resumed task gets a fresh 60-minute cap, so 3 attempts bound a job at about 3 hours of waiting.
- **A paid request whose answer was lost** (2026-12-03, from review): an edit or a video submit that failed after the request may have reached the gateway (read timeout, dropped connection, protocol error) is Permanent, "outcome unknown, not sent again: press Regenerate"; muse.ai may have done and charged the work. Only a request that never connected (`ConnectError`, `ConnectTimeout`, `PoolTimeout`) stays Transient. Polls and downloads are free and keep their retries. A task id outside `^[A-Za-z0-9._:-]{1,200}$` (the downloader's rule; it also goes into the poll URL) fails the job without a resubmit.
- **Image edit answered with a URL** (2026-12-03): the edit is paid for, so the same URL is fetched again after a Transient failure, every poll interval, for up to `MUSE2API_IMAGE_DOWNLOAD_SECONDS` (300 s); then Permanent ("not edited again: press Regenerate"). The edit itself is never sent again. The video download uses the same helper (`_download_until`) up to its cap.
- **Error messages** carry the gateway's own message (one line, at most 500 characters, the key replaced by `[key]`), so the UI can show it. They are raised after the provider span ends, so the gateway's words are not recorded on a span.
- **Timeouts.** One request: `MUSE2API_REQUEST_TIMEOUT_SECONDS` (600 s; the sync image edit can take 240 s upstream plus 60 s to get an account). A video: `MUSE2API_VIDEO_TIMEOUT_SECONDS` (20 min, must be below the 30-minute lease), poll every `MUSE2API_POLL_SECONDS` (5 s). Submit waits at most 60 s, each poll at most 30 s and never past the deadline. Dropped polls and a dropped download of a finished video are retried until the deadline, so a paid generation is not lost to a blip. A submit that times out may have created a task; a retry then pays for a second one (muse2api has no idempotency key).
- **`on_progress`** is called with 0.0 to 1.0 on every unfinished poll; if it raises (a cancelled job's heartbeat answering 409), the poll stops and the exception propagates.
- **Cuts.** `run_frame(video, T)` and `run_concat([Clip(video, T), ...])` take the same user cut time `T` (the downloader sends `item.cutSeconds` to both). Both pick the frame at or before `T` (a 1e-6 tolerance absorbs rounding in ffprobe's printed frame times; `cut_seconds` is `double precision`, so the cut itself arrives bit-equal); `run_frame` writes it, and the concat ends the clip just before it (trimmed in the clip's own frames, then resampled to 24 fps), so the frame that starts the next outfit is shown once. The phase 2 result `meta` is strict (`width, height, duration, fps`), so phase 6 must not add the frame's timestamp to it (its step 40 says to): the concat does not need it.
- **Step failures** are all `ProviderError`s (`PermanentProviderError` for bad inputs, ffmpeg failures and undecodable answers). `run_frame` and `run_concat` block (up to 120 s and 900 s): phase 6 calls them through `asyncio.to_thread`. `run_concat` returns `MediaInfo(width, height, fps, duration)` for the result meta; `run_video` returns `GeneratedMedia` with ffprobe's numbers, not the provider's.
- **Concat** rounds the first clip's size down to even (libx264 yuv420p), letterboxes other sizes into it, and needs every clip to last at least 0.5 s for `flash`.
- **Registry** names: `muse2api` (case-insensitive), matching the downloader's default `OUTFIT_DEFAULT_*_PROVIDER`. An unknown name or missing `MUSE2API_BASE_URL`/`MUSE2API_API_KEY` raises `ConfigError` at build time. The provider owns an `httpx.AsyncClient` unless one is passed; `aclose()` closes it (phase 6 can pass one shared client).
- **Boundary test**: `steps.py` must not reach `httpx`, `psycopg`, the provider modules, `localization.outfit.worker`, `localization.outfit.downloader_client` or `localization.review_worker` (`test_the_steps_do_not_reach_the_worker_loop_or_an_http_client`). Phase 6 should keep its module names in that list.

## Results

- `cd services/localization && uv run pytest tests/outfit -q`: 65 passed.
- `uv run ruff check src/localization/outfit tests/outfit` and `ruff format --check`: clean.
- Spot mutations (not the deferred mutation pass): keeping the cut frame, a looser frame rule, downloading from the answer's host, classifying a 502 `upstream_auth_failed` by status, not retrying a dropped poll or download, raising inside the span: each turns a test red.

