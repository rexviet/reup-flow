---
title: "Outfit tool phase 5: muse2api live spike"
date: 2026-12-02
summary: "The first real call failed because muse2api set a __Host- cookie with a domain. After a fork fix (not pushed), one START edit, one 8 s image-to-video and one SWAP edit worked through the phase 3 provider unchanged: 720x1280, 24 fps, AAC mono 24 kHz, about 1 minute per video."
---

# Outfit tool phase 5: muse2api live spike

## What happened
- Wrote `services/localization/scripts/outfit_spike.py`: `image`, `video` and `frame` over the phase 3 step functions and `Muse2ApiProvider`, unchanged. The gateway URL and key come from the environment or from `docker compose --profile outfit config`, the same way phase 6 will read them. An httpx response hook writes each gateway answer to `<kind>-log.json`: method, path, HTTP status, task id/status/progress and error code. It never writes a header or a body.
- The first START call failed after 0.7 s, before reaching muse.ai: HTTP 502 `upstream_error`, "browser error: Sanitizing cookie failed". I stopped and reported. The user chose to fix the fork.
- Fork fix on branch `fix/host-prefixed-cookies` in `src/muse2api`, commit `65b9b4c`, not pushed. I rebuilt the container from the local submodule with `docker compose -f docker-compose.lite.yml up -d --build muse2api`. The account `acc_61a001cfd5` and its 13 cookies survived in the named volume, and the 2-minute cooldown from the failed call had already passed.
- Re-ran the spike, each paid call once:
  - START: 39.9 s, WEBP 498x885.
  - DANCE: 60.7 s. MP4 8.000 s, 720x1280, 24 fps, H.264 High yuv420p, AAC mono 24 kHz, 2.96 MB.
  - frame at 3.0 s.
  - SWAP with `outfit-03.png`: 46.9 s.
- Task statuses seen: `queued` → `running` → `succeeded` (12 polls, 5 s apart).
- The video and images are in `data/review/outfit-spike-261202/`.

## The cookie bug
The account's cookies include `__Host-hatch_one_tap`. `_set_cookies` gave every cookie `domain: ".muse.ai"`, and a `__Host-` cookie may not carry a domain. Proven in the container's own Chromium, in a throwaway context with dummy values:
- `__Host-` or `__host-` with a domain fails with exactly the request's error;
- the same cookie with `url: "https://muse.ai/"` is accepted.

So the prefix is matched without case, and the fix does the same. The new fork test uses a CDP double that refuses what Chromium refuses. Three of its four tests fail on the old code. The fork's suite is 193 passed.

## Decisions
- **No change to the provider or the defaults.** Status names, the 5 s poll and the 20-minute deadline fit what was measured. The `video_seconds` 8 and `720x1280` defaults are exactly what muse.ai returns. muse2api can wait up to 1500 s in the worst case, beyond the 1200 s deadline. Raising the deadline would leave too little of the 30-minute lease for the download and upload, so it stays.
- **Cut at 3.0 s, not 4 s, for SWAP**: the contact sheet shows her facing the camera with arms out there. That is a better test of whether the pose carries over.
- **Not applied from the fork review:** skipping any non-session cookie Chromium refuses, instead of failing the whole account. It would change failure behaviour beyond the narrow fix the user asked for, so it is listed as an option.
- **Later the same day the user approved it:** fork commit `db31ddc` skips a refused non-session cookie (warning names it, never the value); a refused session cookie or a closed CDP connection still fails. TDD, three mutations each turned the tests red, 199 passed, ruff clean, container rebuilt healthy, account still active.

## Findings
- **Image edits are small:** 498x885 WEBP, about 15 KB. The video from the same account is 720x1280, so the image is probably the chat's preview rendition. The video still came out sharp from it. Worth a fork look for a full-size link.
- **A watermark in a reference image is copied.** `outfit-03.png` has a ✦ sparkle in the corner, and the SWAP output has it too.
- In SWAP she is slightly smaller in frame than in the cut frame. The review gate covers it.
- Source audio is mono 24 kHz room tone. `run_concat` already uses only its own silent stereo track.

## Review
- **The script** was reviewed by a code-reviewer subagent with a canary key echoed back by a fake gateway. The key never leaked, and each paid call ran once. No Critical or High findings. I fixed all three Medium findings:
  - the recorder logs an answer before reading its body;
  - after a submitted video fails, the script warns not to rerun it and names the task id;
  - images are typed from their bytes, and a bad file stops before the paid call.
  I also fixed the five Low findings: an empty prompt stops early, timing starts after the compose lookup, Ctrl-C is logged, `--video-timeout` is only on `video`, and `frame` makes its folder.
- **The fork patch** was reviewed by a second code-reviewer subagent. No Critical or High findings. Six mutations of the fix each turned the new tests red. Nothing in the fork reads cookies back from the browser or needs them on `.muse.ai`: the keepalive and renewal use a hand-built header by name. I applied its Low suggestion: the CDP double also refuses a prefixed cookie set on a non-https URL. Not applied:
  - the Medium about skipping non-session cookies that Chromium refuses (see Decisions);
  - a Low about putting `.muse.ai` in a constant;
  - a Low about possible future `__Http-` prefixes.
- `pytest tests/outfit`: 65 passed. ruff is clean on the script. ruff check is clean on the fork; its `driver.py` was not `ruff format`-clean before this change and was left as it was.

## Next steps
- The user pushes `fix/host-prefixed-cookies` as `rexviet`, merges it in the fork, and commits the `src/muse2api` pointer in reup-flow.
- Phase 6 (worker loop and host process).
- Optional: a full-size image download in the fork; clean outfit references or a SWAP prompt line about ignoring marks.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
