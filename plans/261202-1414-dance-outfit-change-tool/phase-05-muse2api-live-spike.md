---
phase: 5
title: "Phase 5: muse2api live spike"
status: done
priority: P1
effort: "0.5d"
dependencies: [3, 4]
---

# Phase 5: muse2api live spike

## Goal

Prove that muse2api works against the user's real muse.ai account for one image edit and one image-to-video, using the phase 3 provider, before the worker loop and UI are built.

## Why this is a gate

muse2api's README says it has never been tested against a real account, and its browser driver and keepalive are marked "needs live testing". If it does not work, phases 6 to 8 have no working provider. Learning that after building the UI would waste the most work.

## Prerequisites

- The `muse2api` compose service from phase 4 is up and healthy.
- The user has imported their muse.ai cookies with the phase 4 script (`hatch_sess`, `hatch_gw`, `hatch_vml` and `hatch_native_auth_device` at least). The cookies are never pasted into the conversation or into the repo.
- The spike script reads the gateway URL and key the same way the worker will (phase 6): from `docker compose config`, with the loopback port.

## Files to Create / Modify

- Create: `services/localization/scripts/outfit_spike.py`: a small CLI that calls `run_image` and `run_video` with real files and writes the outputs to a folder given as an argument. It stays in the repo as a smoke tool.

## Tasks & Steps

1. Run the script with the character and outfit images the user picks, using prompt START. Save the image.
2. Run it again with that image as the first frame and prompt DANCE. Save the video.
3. Record with ffprobe: duration, size, fps and audio of the returned video, time taken by each call, and the exact task statuses seen while polling (the names muse2api uses for running and finished states).
4. Run one SWAP edit on a frame from that video with a second outfit, to check that two ordered reference images reach muse.ai in the right order.
5. Write the findings to `plans/261202-1414-dance-outfit-change-tool/reports/spike-muse2api.md`: what worked, what failed, and the measured format.

## Decision after the spike

- **It works.** Update the provider's status names and timeouts from the measurements, and set `video_seconds` and `video_size` defaults to what muse.ai really returns. Continue to phase 6.
- **muse2api needs a fix.** Report the failure and the proposed patch to the user first. The patch goes into the fork `rexviet/muse2api` (pushed as `rexviet`), then the `src/muse2api` submodule pointer moves. Nothing is patched inside reup-flow's own tree.
- **muse.ai cannot do it** (for example, no first-frame video). Stop and ask the user whether to switch the first provider to Veo.

## Verification

- The image and video files exist and open, and the report lists the measured numbers.

## Success Criteria

- One real image edit and one real image-to-video went through the phase 3 provider unchanged, or the blocker is documented and the user has decided the next step.

## Checklist

- [x] `services/localization/scripts/outfit_spike.py` (`image`, `video`, `frame`; gateway from the env or `docker compose --profile outfit config`; logs every gateway answer without headers or bodies)
- [x] First START attempt failed before reaching muse.ai: Chromium refused the account's `__Host-hatch_one_tap` cookie set with a domain. The user chose the fork fix.
- [x] Fork fix on branch `fix/host-prefixed-cookies` in `src/muse2api`, commit `65b9b4c` (not pushed; the submodule pointer in reup-flow is not committed). The container was rebuilt from it, and the account survived.
- [x] START image edit: 39.9 s, WEBP 498x885
- [x] DANCE image-to-video: 60.7 s; MP4 8.000 s, 720x1280, 24 fps, H.264 High yuv420p, AAC mono 24 kHz; statuses `queued` → `running` → `succeeded`
- [x] SWAP check with `outfit-03.png` on the 3.0 s frame: 46.9 s; pose from image 1, outfit from image 2 (order right)
- [x] Report: [reports/spike-muse2api.md](./reports/spike-muse2api.md)
- [x] Code review of the script and of the fork patch, findings fixed
- [ ] Push the fork branch as `rexviet`, merge, and commit the `src/muse2api` pointer (user)

## Decision

It works. The provider's status names and timeouts already match what was measured, and the `video_seconds` (8) and `video_size` (`720x1280`) defaults are exactly what muse.ai returns, so nothing in phases 1 to 3 changes. Continue to phase 6. Open items for later, from the report: image edits come back at 498x885 (probably the chat preview), and a watermark in an outfit reference is copied into the SWAP output.
