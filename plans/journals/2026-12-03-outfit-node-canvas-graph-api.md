---
title: "Outfit node canvas: graph API, rules and prompts"
date: 2026-12-03
summary: "The downloader outfit module now works on node and edge graphs: a seeded original-outfit chain, server-side slot rules, Run per node, downstream reset, new default prompts and node-based media links. Review found an upload route with no size cap."
---

# Outfit node canvas: graph API, rules and prompts

## What happened
Implemented phase 2 of `plans/261203-1444-outfit-node-canvas/`.
- New `services/downloader/src/outfit/outfit-graph.ts`. It holds the graph rules as pure functions: the slot table, edge refusal (400 for a malformed edge, 409 for a state conflict), the cycle check, descendants, an upstream-first order for resets, input and clip resolution, and the seeded chain (the original outfit first, then one swap per outfit, and a join of frames 0..N-1 plus the whole last video).
- `outfit.service.ts` was rewritten around one project row lock per action and one reset helper. That helper is shared by accept, cut, edge add/remove, clip reorder and node delete. The worker half is unchanged, except that the claim now answers `node_id` instead of `item_id`.
- `default-prompts.ts` keeps eight defaults by name. DANCE is now exactly `dance-strong.txt`, and a unit test pins this. SWAP and SWAP_BG gain the stance sentences. START_ORIGINAL and START_ORIGINAL_BG are the user-approved drafts.
- Uploads are stored under `outfit/<project>/uploads/<node>.<ext>`. An `outfit_upload` media link now takes an input node id; `role` is gone.
- Tests: a pure unit spec plus the rewritten dashboard and worker e2e specs, 108 tests in total.

## Environment
- Docker's engine was down at the start; it came back after a few minutes. When it came back it auto-started two `reup-lite` containers (muse2api, localization-starter). I left them alone. The other `reup-lite` containers (nest, web, postgres, ...) had exited with code 255 before this session.
- Started the compose `reup-flow-postgres-1` (127.0.0.1:5433) and backed it up before any test: `backups/reup-local-5433-261203-2142-before-outfit-graph-api-tests.dump` (+ `.sha256`; `pg_restore -l` lists 210 entries). Tests use per-run schemas. Stopped the container afterwards.
- Nothing was applied to the lite/Supabase database.

## Decisions
- **Errors split by kind.** A request the slot table forbids is a 400 with an English field message. A state conflict is a 409 with a Vietnamese reason the canvas can show as is.
- **A join needs a picked transition.** Seeded joins have no transition (the column comment says NULL until picked), so Run on a join answers 409 until the user picks one. The old API took the transition in the request body.
- **Default for an unwired palette node.** An `image` node gets SWAP[_BG], because most hand-added image nodes are swap segments; a `video` node gets DANCE[_BG].
- **The reset report.** It lists nodes upstream first, ties broken by canvas position. A cut's own replaced frame job is not listed: the response's `frame_job` already says what replaced it.

## Review findings worth remembering
- **The upload route had no size cap, and no test could see it.** `FileInterceptor('file', { limits: { files: 1 } })` merges its options shallowly, so its `limits` replaced the module's whole `limits`, `fileSize` included. A several-GB file that starts with a JPEG header would have been accepted. The 413 test only covered project creation. The route now passes no options of its own, and a 413 test covers it.
- **A security test never reached its check.** The cross-project input test planted `uploads/character.jpg`, a key shape the new key regex already refuses. It went green without touching the project check. It now plants a real upload key of the other project.
- **Comparing join clips as JSON text.** It only worked because jsonb sorts the key `video_key` (9 characters) before `cut_seconds` (11). Clips are now compared as tuples.
- **Concurrent Run proven, not just dispatched.** The test holds the project row lock from another connection. It waits until `pg_stat_activity` shows both requests blocked on that lock, then releases it and asserts one 201, one 409 and a single job row.

## Results
- `TEST_DATABASE_URL=postgres://reup:reup@localhost:5433/reup npx jest -i test/outfit`: 108/108.
- `tsc --noEmit`, `eslint` on the touched files, and `npm run build`: clean.
- No old suites and no mutation runs (deferred to the end of the plan). The new review tests were not red-checked against the old code; the mutation pass at the end should include them.

## Next steps
- Phase 3 builds the canvas against the response shapes recorded in the phase 2 file.
- Left as they are: `outfit.internal.controller.ts` drops the module's `fields: 20` the same way (pre-existing, low); media links resolve one row per item; `dashboard.media.controller.ts` still mentions `role` in a doc comment (outside phase 2's files).

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
