---
title: "Outfit tool phase 3: providers and step functions"
date: 2026-12-02
summary: "Provider interfaces, a muse2api provider checked against the gateway's real source, and the image/video/frame/concat steps on real ffmpeg media; review found that the concat would have shown every cut frame twice."
---

# Outfit tool phase 3: providers and step functions

## What happened
Implemented phase 3 of `plans/261202-1414-dance-outfit-change-tool/` in `services/localization`:
- `src/localization/outfit/`: `providers.py` (`InputImage`, `GeneratedMedia`, `ImageProvider`, `VideoProvider`, `RateLimited`), `settings.py` (`OutfitSettings`: `MUSE2API_*`), `muse2api.py` (`Muse2ApiProvider`), `registry.py` (`build_image_provider`, `build_video_provider`), `steps.py` (`run_image`, `run_video`, `run_frame`, `run_concat`).
- `tests/outfit/`: `muse2api_double.py` (an `httpx.MockTransport` double), `test_muse2api.py`, `test_registry.py`, `test_steps.py`. 65 tests.
- No paid call: muse2api's source (the fork at `efc06dd`) was cloned read-only into the session scratchpad to model the double on it. Nothing ran against muse.ai.

## Decisions
- **The double follows the gateway's source, not the plan's paraphrase.** Real status names are `queued/running/succeeded/failed/cancelled`; media is public; media URLs use muse2api's `public_base`; a dead muse.ai session is a 502 `upstream_auth_failed`. The provider accepts the plan's spellings too.
- **Own HTTP wrapper instead of `OpenAICompatClient`.** That client raises from the status alone and drops the body; the body's `code` is what separates a dead session from a glitch (both 502). Same span helper, bearer header and transport-error mapping.
- **Media fetched from the configured base by path only.** The key never goes to the public tunnel host, and a compose-internal or public URL in the answer does not matter.
- **Gateway messages in errors** (redacted, 500 chars) so the UI can say "import fresh cookies"; raised after the span closes so they are not exported.
- **Frame counter as colour, not drawtext.** Each test frame's luma encodes its number and each clip has its own chroma; the oracle is every frame decoded in order, not the seeking code under test.

## Review (code-reviewer subagent) and fixes
- **High:** `run_concat` assumed `cut_seconds` was `run_frame`'s returned time, but the downloader sends the user's player time to both, and the phase 2 meta has no field for the taken time. With a time between frames the concat rounded to the nearest output frame, so the frame that starts the next outfit was shown twice (shown at 24, 25 and 30 fps). Fixed: the concat resolves the cut by `run_frame`'s at-or-before rule and trims in the clip's own frames before resampling. New tests use the user's time and a 30 fps clip; the old behaviour turns them red.
- **Medium, fixed:** 501 `not_implemented` is Permanent; a dropped download of a finished (paid) video is retried until the deadline; submit/poll timeouts are short and capped by the deadline; gateway text no longer lands on spans; `DecompressionBombError` maps to `UnusableAnswer`.
- **Low, fixed:** media paths with a prefix, frames without timestamps keep their index, odd first-clip size rounded to even, empty key refused, `aclose()`, docstrings say `run_frame`/`run_concat` block, a misnamed test.
- **Left for the user (spec decision):** muse2api marks retryable browser failures `upstream_error`/`internal_error`, and a graceful gateway shutdown marks running tasks `cancelled`. The plan says a failed task is Permanent, so these stay Permanent; a test pins it. Making them Transient would retry (and re-spend muse.ai credit) automatically instead of waiting for the user's "regenerate".

## Results
- `uv run pytest tests/outfit -q`: 65 passed. `ruff check`, `ruff format --check`: clean.
- Spot mutations of the main guards each turned a test red. The full mutation pass stays deferred to the end of the plan.
- Unrelated failures seen in wider runs, not touched: `tests/providers/test_openai_compat.py` (4) and `tests/test_secret_canary.py[synthesize-timeout]` (uncommitted STT/TTS changes), `tests/architecture/test_workflow_imports.py` (`AgentRunError` import in `video_localization.py`, already at HEAD).

## Lesson
The first concat test passed `run_frame`'s own output back in. That test agreed with itself and missed what the downloader actually sends. Reading the caller (`outfit.service.ts`) caught it, and so did a fixture whose frame rate is not the output's.

## Next steps
- Phase 6: call `run_frame`/`run_concat` with `asyncio.to_thread`; send the user's cut to both; do not put the frame time in the result meta (the phase 2 schema is strict, phase 6 step 40 would get a 400); keep its module names in the steps boundary test.
- Phase 5: record the real status names and the video format.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
