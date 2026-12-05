---
phase: 8
title: "Phase 8: Real end-to-end run and docs"
status: done-with-concerns
priority: P1
effort: "0.5d"
dependencies: [1, 2, 3, 4, 5, 6, 7]
---

# Phase 8: Real end-to-end run and docs

## Goal

Run one real project with 2 outfits through the dashboard, real muse2api and the pm2 worker. Run the deferred mutation checks. Document how to set up and use the tool.

## Tasks & Steps

1. **Real run.** Apply the migration with `scripts/apply-migrations.sh` (it takes the backup), start the stack and `reup-outfit-worker`, with the `muse2api` compose service up and the user's cookies imported, create a project on `#/outfit` with the user's character and 2 outfits. Go through generate, regenerate once, accept, cut, the second outfit, and join in both modes. Then run a second, shorter project with a background image and check that the background survives into the second outfit's video.
2. **Check the output.** ffprobe the final mp4 (duration equals the sum of the trims, minus 0.25 s per join for flash; 24 fps; one video and one audio stream). Extract frames around each join, as in the hand-made version, and look at them: the pose must carry over at the cut.
3. **Crash check.** Stop the worker during a video job, start it again, and confirm the job is reclaimed after the lease and finishes, or fails after 3 attempts with a clear error.
4. **Mutation checks**, deferred to here per the project's practice. For each guard, break it, require the tests to go red, then restore it and confirm the code is back to the original:
   - the migration CHECKs;
   - the stale-claim re-check in the result transaction;
   - the downstream reset;
   - the "previous cut frame required" rule;
   - the provider's handling of a `failed` task and of a missing `result.url`;
   - the concat offsets for `flash`.
5. **Docs.** Add a section to `docs/admin-dashboard.md` (Vietnamese, like the rest of that file): what the tab does; how to start the `muse2api` service and import or refresh the cookies with the phase 4 script (no cookie values in the docs); the `.env` keys; how to start `reup-outfit-worker`; and how to add a provider (implement the protocol, register it in `outfit/registry.py`). Update `README.md` only if it lists host workers.
6. **Hand the result over.** Copy the final mp4 to `data/review` so the user can watch it.

## Verification

- Final mp4 and the join frames inspected; numbers recorded in the phase report.
- All suites green: `pnpm --filter downloader test`, `pnpm --filter web test`, `cd services/localization && uv run pytest tests/outfit -q`.

## Success Criteria

- The plan's success criteria in `plan.md` are all checked, with evidence.
- Each mutation turned a test red, and the code was restored.

## Todo

- [x] Migration applied on the lite database (backup taken and restore-verified by the script)
- [x] `nest` and `web` rebuilt, `reup-outfit-worker` started under pm2
- [x] Real run on `#/outfit` in Chrome: generate, regenerate once, accept, cut, second outfit, join in both modes, final chosen
- [ ] Background project: skipped (the user's choice; no background image supplied)
- [x] Output checked with ffprobe and join frames
- [ ] Crash check: not run (it needs another paid video; not in the run the user scoped)
- [ ] Mutation checks: not run, the user's choice (machine overloaded)
- [x] Docs: `docs/admin-dashboard.md` section "Đổi trang phục", `README.md` rows
- [x] Final videos in `data/review/outfit-e2e-261203/`

## Results (2026-12-03)

Deploy:
- `scripts/lite.sh migrate`: `apply 261202-outfit-projects.sql`, the others skipped. Backup `backups/migrations-20261203-081143-81281.dump` (sha256 checked; the script restores it into a scratch database before applying).
- `nest` rebuilt (232 s), healthy; `web` rebuilt (nginx outfit upload location present). `reup-outfit-worker` under pm2 with `COMPOSE_FILE=docker-compose.lite.yml COMPOSE_ENV_FILES=.env,.env.lite`, 0 restarts, no errors in its logs.
- Suites before the deploy: worker `pytest tests/outfit` 138 passed, web vitest 248 passed, downloader outfit e2e + outfit migration + schema drift + dashboard repository 122 passed. The full downloader run had 10 failing suites, none outfit related (hard-coded `localhost:5432`, activity names from other uncommitted localization work, the known compose allowlist drift).

Real run, project `883b867c-6513-4535-9c24-7b7270422ae6` ("Phase 8 e2e"), character `red-outfit-face-v2/front.png`, outfits `outfit-02.png`, `outfit-03.png`, no background, all through the tab in Chrome:

| Step | Job | Time | Output |
|---|---|---|---|
| START image | a26cdd83 | 42 s | WEBP 498x885 |
| START image, regenerate | afa2a84a (accepted) | 37 s | WEBP 498x885 |
| DANCE video 1 | 4a7b6d03 | 68 s | MP4 **8 s 704x1248** 24 fps |
| cut at frame 108 (4.50 s; sent 4.5208 = frame middle) | frame 264c8039 | 5 s | PNG 704x1248 |
| SWAP image | 8f57b55c | 55 s | WEBP 498x883 |
| DANCE video 2 | fc641b96 | 60 s | MP4 **10 s 720x1280** 24 fps, 240 frames |
| join, cut | 4ad09390 | 9 s | 14.500 s, 348 frames (108 + 240), 704x1248, 24 fps, AAC stereo 48 kHz |
| join, flash (chosen as final) | 40f60b75 | 9 s | 14.250 s (14.5 - 0.25), 342 frames, same streams |

Paid calls: 5 (3 image edits, 2 videos), each ran once, no failure, no retry. Every job `attempts == 1`.

Quality:
- Face and identity kept across both outfits; full body in frame in both videos; choreography followed (turn to the back, hair flip, hands clasped at the end).
- SWAP kept the cut frame's arms-out pose and the studio, slightly smaller in frame; legs went from a step to standing.
- **Pose does not carry over at the join.** The outfit 2 video does not start from its accepted image: frame 0 is a neutral standing pose with arms down, while the image has arms out. So the cut frame (arms out) jumps to arms down. The video job's input was the right image (checked in the job input). muse.ai's image-to-video treats the image as a reference more than an exact first frame, at least sometimes; video 1's frame 0 did match its (neutral) image.
- muse.ai returned different sizes and lengths (8 s 704x1248, 10 s 720x1280) for the same request. ffprobe-based meta and the concat's normalisation handled it.
- Watermark: the ✦ of `outfit-03.png` was not copied this time (corner of the SWAP image and of the outfit 2 video checked).
- Flash: outfit 1 cuts to full white (frame 103), then fades into outfit 2 over about 6 frames.
- The project header still reads "video 8 s 720x1280" (the requested size), not what came back.

Files in `data/review/outfit-e2e-261203/`: `final-flash.mp4` (final), `final-cut.mp4`, `outfit1-video.mp4`, `outfit2-video.mp4`, `outfit1-image.webp`, `outfit1-cut-frame-108.png`, `outfit2-image.webp`, `final-cut-join-frames.png`, `final-flash-join-frames.png`.

Code change: the docstring of `outfit/registry.py` named `OUTFIT_IMAGE_PROVIDER`/`OUTFIT_VIDEO_PROVIDER`; it now names the real `OUTFIT_DEFAULT_*_PROVIDER` (comment only).

Not done: the background project (skipped by the user), the crash check (needs another paid video), the mutation checks (the user's choice).
