---
title: "Outfit node canvas: deploy, real run and the mutation pass"
date: 2026-12-03
summary: "Migration applied on the lite database with a restore-tested backup, nest and web rebuilt, and one 2-outfit project driven through the new canvas in Chrome: 6 paid calls, each once. The first two joins now start on their image; the third keeps the pose but not the size. The end-of-plan mutation pass caught 20 of 21 guards after one new test."
---

# Outfit node canvas: deploy, real run and the mutation pass

## What happened
- The lite stack was down when I started: every container had exited with 255 and pm2 was empty, apart from `muse2api` and a `localization-starter` restarting because `temporal` was down. I brought back the old `nest` and `web` images without building, plus `redis`, `parser` and `temporal`. Before that I checked the lite `localization_outbox`, and it is empty. The held batch lives in the local database, so the starter had nothing to dispatch.
- I deleted the old test project through the old API while the old `nest` still served it (11 files removed). Its results were already in `data/review/outfit-e2e-261203/`.
- `scripts/lite.sh migrate` applied only `261203-outfit-node-canvas.sql`. Before applying, the script restore-tested the backup `backups/migrations-20261203-222943-21198.dump`. Afterwards I checked its sha256 and listed it with `pg_restore -l`.
- I rebuilt `nest` and `web` in 60 s from cached layers, then started `reup-outfit-worker` under pm2 with the lite compose variables.
- The Claude-in-Chrome extension was not available to this session. I drove a real Chrome 158 instead (headless, its own profile in the scratchpad, Playwright over CDP), and stopped it after the run.
- **Checks that only a browser could make:** a dragged node kept its new place after a poll and a reload. A dragged wire created the edge. A wire against the rules was neither drawn nor sent, and its reason appeared at the top of the page. A wire that would reset a chosen variant asked first, and Hủy sent nothing.
- **The run:** project `321174d2…`, with 3 Gen ảnh, 3 Gen video, 2 cuts at frame 60 and 2 joins, using the flash join as the final. That made 6 paid calls, all with `attempts = 1`. I copied each output to `data/review/outfit-canvas-261203/` as soon as it finished.
- **Mutation pass for the whole plan:** 21 mutations over the server graph rules, the resets, the single paid job, the upload cap, the cross-project key check and the canvas guards. I used a scratch harness with snapshot/restore under trap, printed diffs, required positive test counts, bounded runs and ran green controls first. The test database (compose Postgres, 5433) was backed up first and stopped afterwards.

## Findings
- **Continuity improved but is not solved.** Videos 1 and 2 start on exactly their image, so join 1 is seamless. Video 3 starts in the right pose but smaller and lower in the frame, so join 2 jumps in scale. The first-frame prefix fixed the pose jump the list-UI run had, but not the reframing.
- **muse.ai returned 8.04 s 720x1280 every time on this run.** The earlier run got 704x1248 and a 10 s clip.
- **Wiring never changes a prompt.** A `Gen ảnh` added from the palette carries SWAP. Wired to the character it shows START but still holds SWAP text until "Prompt mặc định" is pressed. This is by design, and the docs now say it.
- **Mutation results:** 20 caught, 1 survived.
  - Two entries first went red only because `if (false)` failed the TypeScript compile. A compile failure is not evidence, so I rewrote them as `(0 as number) === 1`, and real assertions caught both.
  - The in-flight guard in `perform` survived at first. No test tried a second action while a confirm was open, and `busy` is not set during that wait. I added one test in `OutfitNode.test.tsx`, and it goes red under the mutation.
  - **The survivor:** the drag filter in `onNodeDragStop`. It cannot be reached in jsdom, and the cost of the gap is an idempotent PATCH.
- **My own timing numbers were wrong.** I first wrote image and video times from my own 10 s polling loop. The reviewer compared them with the worker log ("103 s" was really 98 s, and the "10 s" cut was really 2 s). The worker log is the source now.
- `docker stop` of the test Postgres reported exit 137 (killed after the grace period). A backup was taken before the tests.

## Decisions
- I stayed inside 6 paid calls: no regeneration, even for the reframed video 3.
- I left the deployed services running, as after the old run: `nest`, `web`, `redis`, `parser`, `temporal`, `muse2api`, the starter and the worker. Stopped: Chrome and the test Postgres.
- I fixed a stale doc comment about `role` in `dashboard.media.controller.ts`. It is a comment only, so I did not redeploy.

## Review
A read-only reviewer checked the docs against the source and the media files, and checked the new test.
- **The test:** judged real and not vacuous.
- **Docs, fixed:** the timings, the `_BG` rule (START needs a background wire, while SWAP and DANCE only need a background node in the project), the background wired into the seeded first image, node names counted from 1, and node delete resetting what it fed.
- **Left as is:** a blocked action under the in-flight guard is dropped silently. The confirm overlay covers the canvas, so a real pointer cannot reach that case.

## Next steps
- Decide whether to spend one more video on segment 3, or to add a "check the first frame" hint, or to try a provider that honours a first frame.
- Optionally cover the drag filter in a browser test.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
