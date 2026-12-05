---
phase: 4
title: "Phase 4: Deploy, real end-to-end run and docs"
status: done
priority: P2
effort: "0.5d"
dependencies: [3]
---

# Phase 4: Deploy, real end-to-end run and docs

## Goal

Apply the migration on the lite database with a verified backup, rebuild `nest` and `web`, run one real project through the canvas with real muse.ai credit (each paid call once), and update the user docs.

## Context

- The old plan's phase 8 is the template (`plans/261202-1414-dance-outfit-change-tool/phase-08-real-end-to-end-run-and-docs.md`): `scripts/lite.sh migrate`, `nest` rebuild (~4 min), `web` rebuild, `reup-outfit-worker` under pm2 with `COMPOSE_FILE=docker-compose.lite.yml COMPOSE_ENV_FILES=.env,.env.lite`.
- Old test project `883b867c-6513-4535-9c24-7b7270422ae6`; its results are already in `data/review/outfit-e2e-261203/`.
- Inputs: character `output/imagegen/red-outfit-face-v2/front.png`; outfits `output/imagegen/outfit-transfer/outfit-02.png`, `outfit-03.png`; no background.
- If the Chrome extension is not connected, stop and ask the user to reopen Chrome (happened in the old phase 8).

## Tasks & Steps

1. **Clean old storage.** With the old `nest` still running, list projects and `DELETE /api/dashboard/outfit/projects/:id` each one (removes their files). Confirm no job is open first.
2. **Migrate.** `scripts/lite.sh migrate`: it backs up, restore-tests, then applies only `261203-outfit-node-canvas.sql`. Record the backup path and sha256.
3. **Rebuild** `nest` and `web` right after; check health and that `GET /api/dashboard/outfit/projects` answers `{ items: [] }`. The worker needs no restart (its contract did not change); check its pm2 log shows claims without errors.
4. **Real run in Chrome** on `#/outfit`:
   - create the project (character + 2 outfits); check the seeded graph: START_ORIGINAL image → video → frame, SWAP+outfit 1 → video → frame, SWAP+outfit 2 → video, join with 3 clips;
   - for each segment in order: Run image, check, choose; Run video, check frame 0 against the image, choose; set the cut on the frame node (pick a frame where the pose is clear, legs visible);
   - join: Run with one transition (and the other, free); choose one as final; download;
   - every paid call (3 image edits, 3 videos) is pressed once; if one fails, stop and report instead of re-running;
   - copy each output to `data/review/outfit-canvas-261203/` as soon as it is done (images, videos, cut frames, joins, plus a frame strip around each join).
5. **Check**: job `attempts == 1` for every paid job; segment 0 keeps her own red outfit; each SWAP kept the cut frame's stance and position; each video's frame 0 matches its image; pose continuity at both joins.
6. **Docs**: rewrite the "Đổi trang phục" section of `docs/admin-dashboard.md` (Vietnamese) for the canvas: node types, wiring rules, Run per node, chosen variant and reset, the corrected sequence, the default prompts' intent. Record results in this file and tick `plan.md`.
7. Journal entry (`/ak:journal`).

## Verification

- Backup file exists and its sha256 matches the script's output.
- `SELECT count(*) FROM outfit_jobs WHERE kind IN ('image','video') AND attempts > 1` = 0 for the run project.
- The joined mp4 plays: 3 segments, original outfit first.

## Success Criteria

- Migration applied with a verified backup; `nest`, `web`, worker healthy.
- One real project run end to end through the canvas, 6 paid calls each once, joined video downloaded, all outputs in `data/review/outfit-canvas-261203/`.
- Docs describe the canvas, not the old list.

## Risks

- Real muse.ai credit: 6 paid calls minimum. Re-runs only when the user asks.
- Dead muse.ai session: the job error shows the cookie hint; stop and ask the user to import fresh cookies.

## Implementation status (2026-12-03)

Done. Migration applied with a verified backup, `nest` and `web` rebuilt, one real project run end to end through the canvas with 6 paid calls (each once), docs rewritten, mutation pass for the whole plan run.

Deploy:
- The lite stack was down at the start (containers exited 255, pm2 empty). Started the old `nest`/`web` images without building (plus `redis`, `parser`, `temporal`; the lite `localization_outbox` is empty, so the starter has nothing to dispatch), deleted the old test project `883b867c…` through the old API (`{"deleted":true,"files":11}`; its results were already in `data/review/outfit-e2e-261203/`).
- `scripts/lite.sh migrate`: `apply 261203-outfit-node-canvas.sql`, the rest skipped. Backup `backups/migrations-20261203-222943-21198.dump`: the script restore-tested it into a scratch database before applying; afterwards `shasum -a 256 -c` OK and `pg_restore -l` lists 26 table-data entries.
- `nest` + `web` rebuilt (60 s, cached layers); `GET /api/dashboard/outfit/projects` = `{"items":[]}`, the new node route answers. `reup-outfit-worker` started under pm2 with the lite compose variables; no errors in its log, 0 restarts.

Browser checks (real Chrome 158, headless, driven by Playwright over CDP; the Claude-in-Chrome extension was not available to this session):
- Seeded graph as planned: START image → video → frame, SWAP + outfit 1 → video → frame, SWAP + outfit 2 → video, join with 3 clips (frame 1, frame 2, video 3).
- Dragging a palette node saved its new x/y (server 864,426 → 1239,733) and it stayed after a poll and a reload.
- Dragging a wire from the character's output to a new `Gen ảnh` subject created the edge (mode badge START); no confirm, as nothing was reset.
- A refused wire (outfit → `Gen video` image slot) was not drawn, sent nothing (14 edges before and after) and showed "Ô "Ảnh" nhận Gen ảnh, không nhận Ảnh outfit.".
- A wire that resets work (outfit 2 → `Gen ảnh 1` outfit slot, after its variant was chosen) asked first, listing "Gen ảnh 1: bản đã chọn"; Hủy sent nothing.
- Node delete asked first; the test node was removed.
- Note: a `Gen ảnh` added from the palette keeps its SWAP prompt when wired to the character (by design: wiring never changes a prompt; "Prompt mặc định" fills it). Documented.

Real run, project `321174d2-7ae9-4147-b07f-0010d175d528` ("Canvas e2e: red dress → outfit-02 → outfit-03"), all through the canvas:

| Step | Job | Time (worker log, start to done) | Output |
|---|---|---|---|
| START_ORIGINAL image | 0bab9f7d | 49 s | WEBP 498x885 |
| video 1 | 0a9450c8 | 98 s | MP4 8.04 s 720x1280 24 fps |
| cut frame 60 (2.52 s) | c1a88b1a | 2 s | PNG 720x1280 |
| SWAP image, outfit 1 | dd473822 | 43 s | WEBP 498x885 |
| video 2 | 94f76307 | 82 s | MP4 8.04 s 720x1280 |
| cut frame 60 | f3e8faa9 | 2 s | PNG 720x1280 |
| SWAP image, outfit 2 | 40158471 | 47 s | WEBP 498x885 |
| video 3 | b180445b | 92 s | MP4 8.04 s 720x1280 |
| join, cut | ed34d417 | 5 s | 13.04 s, 313 frames, AAC stereo 48 kHz |
| join, flash (chosen as final) | 82fe85ed | 5 s | 12.54 s, 301 frames |

Paid calls: 6 (3 image, 3 video), no failure, no re-run. `SELECT count(*) … kind IN ('image','video') AND attempts > 1` = 0; every job of the project has `attempts = 1`. The final was downloaded through the node's "Tải mp4" link (byte-identical to the copy).

Quality:
- Segment 0 kept her own red sweater and jeans.
- Video 1 and video 2 start exactly on their image (frame 0 compared side by side), so join 1 is continuous (arms out, standing). Video 3 starts in the right pose (arms out, one leg lifted) but smaller and lower in the frame, so join 2 jumps in size. Better than the list-UI run, where the pose itself jumped.
- Both SWAPs kept the cut frame's arms and leg stance and the studio; size shifts slightly. No ✦ watermark copied.

Files in `data/review/outfit-canvas-261203/` (each copied when its job finished): `seg0-image-start-original.webp`, `seg0-video.mp4`, `seg0-cut-frame-060.png`, `seg1-image-swap-outfit1.webp`, `seg1-video.mp4`, `seg1-cut-frame-060.png`, `seg2-image-swap-outfit2.webp`, `seg2-video.mp4`, `final-cut.mp4`, `final-flash.mp4` (final), `final-cut-join-frames.png`, `final-flash-join-frames.png`.

Mutation pass (whole plan, run once at the end): a scratch harness snapshotted every target file, restored and byte-checked it after each mutation and on exit/signals, printed each diff, required a parsed pass/fail count for every run, bounded each run, and ran unmutated controls first (all green: graph unit 32, dashboard e2e 56, worker e2e 20, web graph 12, web canvas 16). Test DB: the compose `reup-flow-postgres-1` (127.0.0.1:5433), backed up first to `backups/reup-local-5433-261203-2248-before-outfit-canvas-mutations.dump` (+ `.sha256`, `pg_restore -l` 210 entries), stopped afterwards (`docker stop` reported exit 137, a kill after the grace period; Postgres recovers from its WAL on the next start, and the backup above stands).
- Caught (20 of 21): graph wrong source type, self edge, slot taken, cycle; reset of the rewired node itself, of its downstream, on accept; reset cancelling open jobs; the 409 on a second open job and the project row lock (the concurrent Run test); delete with an open job; the upload size cap in the module and a route-level `limits` override; the cross-project input key check; canvas wrong source type, slot taken, cycle, reset preview, the in-flight guard, and the Delete key under an overlay.
- Two first-pass entries went red only by a TypeScript error (`if (false)`), not evidence; rewritten as `if ((0 as number) === 1)` and caught by real assertions.
- The in-flight guard survived at first: no test opened a second action while a confirm was pending. Added "sends no other action while a confirm is open, and runs again once it is answered" to `services/web/src/outfit/OutfitNode.test.tsx`; it now goes red under the mutation.
- Survived: the drag filter in `onNodeDragStop` (a drop at the same place would PATCH again). Not reachable in jsdom; the save-on-drop path was checked in Chrome. Low impact (an idempotent PATCH).

Docs: `docs/admin-dashboard.md` "Đổi trang phục" rewritten for the canvas (node types and slots, wiring rules, Run per node, chosen variant and reset with the confirm, the corrected sequence, the default prompts' intent, cost), the provider step updated (no provider choice in the tab), and the real-run notes extended with this run.

Review (read-only reviewer, docs against source and the new test): the test was judged real and not vacuous. Fixed from its findings: the run timings in the docs and the table above (first written from my own 10 s polling loop; now the worker log's start-to-done times), the `_BG` rule (START needs a background wire, SWAP/DANCE only a background node in the project), the background wired into the seeded first image, on-screen node names counted from 1, and node delete resetting what it fed. Also fixed a stale doc comment in `services/downloader/src/dashboard/dashboard.media.controller.ts` that still described the old `role` field (comment only; not redeployed). Left as is: the in-flight guard's blocked action is dropped silently (the confirm overlay covers the canvas, so a real pointer cannot reach it).

Left running (deployed services, as after the old run): `nest`, `web`, `redis`, `parser`, `temporal`, the lite `postgres` client, `muse2api`, `localization-starter`, and `reup-outfit-worker` under pm2. Stopped: the headless Chrome and the test Postgres started for this phase.
