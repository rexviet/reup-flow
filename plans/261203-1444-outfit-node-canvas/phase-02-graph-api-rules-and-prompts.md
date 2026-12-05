---
phase: 2
title: "Phase 2: Graph API, rules and prompts"
status: done
priority: P2
effort: "1.5d"
dependencies: [1]
---

# Phase 2: Graph API, rules and prompts

## Goal

Rework the downloader `outfit` module from items to a graph: seed the corrected chain on create, node and edge routes with server-side validation, Run per node, choose variant with downstream reset, new default prompts, and node-based media links. The internal worker routes keep their contract.

## Context

- Module: `services/downloader/src/outfit/` (`outfit.service.ts` 708 lines: `inProject` row lock, `enqueue` with the unique-index 409, `accept` with the "built from current inputs" check via `sameJson`, `resetItem`/`resetAfter`/`clearFinal`, worker claim/result/heartbeat/provider-task). Keep the patterns; replace the item logic.
- Rules and prompt texts: `plan.md` sections "Graph rules", "Default prompts", "Pre-seeded graph".
- Worker contract that must not change: claim answer fields the worker reads (`id`, `claim`, `kind`, `provider`, `input`, `input_count`, `attempts`, `provider_task_id`, `lease_expires_at`), the input shapes (image `{prompt, inputs}`, video `{prompt, inputs, seconds, size}`, frame `{inputs, seconds}`, concat `{inputs, clips, transition}`), and every internal route. Replace `item_id` by `node_id` in the claim answer (the worker ignores both; confirm with `rg -n "item_id" services/localization/src/localization/outfit`, which today has no hit).
- Media links: `outfit_upload` today takes `{ id, role }` (project or item id). Files: `src/dashboard/dashboard.schemas.ts` (~line 96), `media-token.ts` (`OUTFIT_UPLOAD_ROLES`), `dashboard.media.ts` (~lines 175-200, 327).

## Files to Create / Modify

- Modify: `outfit.service.ts` (graph rules; split the pure graph checks into a new `outfit-graph.ts` if the service passes ~800 lines: slot table, cycle check, descendants, input resolution, default-prompt choice)
- Modify: `outfit.repo.ts` (node and edge CRUD, jobs by node, cancel open jobs of nodes)
- Modify: `outfit.controller.ts`, `outfit.schemas.ts`, `outfit-keys.ts` (`uploadKey(project, nodeId, ext)`, key regex accepts `uploads/<uuid>`), `default-prompts.ts`
- Modify: `outfit.internal.controller.ts` only for `node_id` in the claim answer
- Modify: `src/dashboard/dashboard.schemas.ts`, `media-token.ts`, `dashboard.media.ts` (`outfit_upload` = `{ kind, id: nodeId }`, resolves `outfit_nodes.upload_key`; drop the role)
- Rewrite: `test/outfit/outfit.e2e-spec.ts`, `test/outfit/outfit-harness.ts`; adjust `test/outfit/outfit.internal.e2e-spec.ts` (jobs now need a node)

## Dashboard routes (`/api/dashboard/outfit`)

| Method and path | Purpose |
|---|---|
| `POST /projects` (multipart `name`, `character`, `outfits` in order, optional `background`) | Store uploads under `outfit/<p>/uploads/<node>.<ext>`, create the project and the pre-seeded graph (nodes, edges, positions, default prompts) in one transaction |
| `GET /projects`, `GET /projects/:id` | List; detail = project + `nodes[]` (with `output_job_id`, prompt, cut, transition, x, y) + `edges[]` + `jobs[]` (all, newest first, each with `node_id`) |
| `PATCH /projects/:id` | name, providers |
| `DELETE /projects/:id` | rows + every recorded key (uploads and outputs) |
| `GET /prompt-defaults` | `{ start_original, start_original_bg, start, start_bg, swap, swap_bg, dance, dance_bg }` |
| `POST /projects/:id/nodes` | JSON `{ type, x, y, prompt? }` for `image`/`video`/`frame`/`concat`; multipart `{ type, x, y, file }` for input types |
| `PATCH /nodes/:id` | `{ x?, y?, prompt?, transition? }`; none of these resets anything |
| `DELETE /nodes/:id` | 409 while it has an open job; else delete node, edges, job files; reset what was downstream |
| `POST /projects/:id/edges` | `{ source_id, target_id, slot }`; validated (table in `plan.md`, cycle, same project); clip edges get the next position; resets the target and downstream |
| `DELETE /edges/:id` | resets the target and downstream; clip positions re-packed |
| `PUT /nodes/:id/clips` | `{ edge_ids: [...] }` full new order for a `concat` node; resets it |
| `POST /nodes/:id/run` | Enqueue the job for `image`, `video` or `concat` from the node's current inputs and prompt (frozen in `input`). 409 with a Vietnamese reason when a slot is missing, a source has no output, the prompt is empty, or a job is open |
| `PUT /nodes/:id/cut` | `{ seconds \| null }` on a `frame` node: `0 < seconds < duration` of its source video; enqueues the frame job (free ffmpeg) and points `output_job_id` at it; resets downstream |
| `POST /jobs/:id/accept` | Choose the variant for its node (rules in `plan.md`); resets downstream when it changes |
| `POST /jobs/:id/cancel` | As now |

Every mutating route returns `{ reset: [{ node_id, cleared: ('output'|'cut')[], cancelled_job_ids }] }` plus what it created, so the UI can say what changed.

## Tasks & Steps

1. `default-prompts.ts`: add the prefix, the SWAP stance sentences and START_ORIGINAL[_BG] exactly as written in `plan.md`; DANCE prefix copied verbatim from `output/outfit-strong-prompt-261203/dance-strong.txt` (first paragraph). Export `defaultPromptFor(nodeType, subjectType, hasOutfit, hasBackgroundEdge, projectHasBackground)`.
2. Graph helpers: slot table, `validateEdge`, cycle check, `descendants(nodeId)`, `resolveInputs(node)` → ordered keys or the missing reason, `currentClips(concat)`.
3. Seeding on create (layout: column per segment, rows image/video/frame; inputs in column 0).
4. Routes and service methods above, each inside `inProject` (project row lock). Reset = one helper used by accept, cut, edge add/remove/reorder and node delete.
5. Media kind change.
6. E2e specs (real test DB, local-disk storage):
   - create with 2 outfits, with and without background: node and edge counts, START_ORIGINAL vs START_ORIGINAL_BG, SWAP vs SWAP_BG, DANCE prefix present, concat clips frame 0, frame 1, video 2;
   - each slot rule refused (wrong source type, second edge on a single slot, cycle, other project, edge into an input node);
   - run preconditions and their 409s; run freezes inputs in today's order (START_ORIGINAL `[character]`, with background `[character, background]`, SWAP `[frame output, outfit]`);
   - accept: older variant 409; downstream reset clears chosen variants and cuts, cancels open jobs, leaves upstream and siblings alone; prompt edit and drag reset nothing;
   - edge removal resets the target; clip reorder resets concat only;
   - delete node with an open job 409; otherwise downstream reset and files removed;
   - concat input: clip from frame = source video + cut, clip from video = full;
   - media link for an input node and a job; a foreign id resolves nothing;
   - internal: claim answers `node_id` and the unchanged input shapes; the existing internal cases still pass on node-keyed jobs.

## Verification

- `pnpm --filter downloader test -- test/outfit`
- `pnpm --filter downloader lint` and `pnpm --filter downloader build`
- Not run: other downloader suites, worker tests, mutation passes (user policy). The worker is not touched.

## Success Criteria

- Every rule in `plan.md` "Graph rules" has a passing e2e test.
- The worker's claim, input, result, heartbeat and provider-task calls work unchanged.
- A paid job is enqueued only by `POST /nodes/:id/run`.

## Implementation status (2026-12-03)

Done. The module is a graph: pure rules in `src/outfit/outfit-graph.ts` (slot table, edge refusal, cycle check, descendants, upstream-first order, input and clip resolution, seeding); the service holds the project row lock for every action and runs one reset helper for accept, cut, edge add/remove, clip reorder and node delete. Not deployed; nothing applied to the lite database.

Response shapes (for the canvas):
- Project detail: `{ id, name, image_provider, video_provider, video_seconds, video_size, created_at, updated_at, nodes[], edges[], jobs[] }`. Node: `{ id, type, x, y, prompt, cut_seconds, transition, output_job_id, created_at, updated_at }` (no upload key; use the media link). Edge: `{ id, source_id, target_id, slot, position }`. Job: `{ id, project_id, node_id, kind, provider, input, state, attempts, output_meta, error, created_at, updated_at }`, all jobs newest first.
- List: `{ items: [{ id, name, node_count, created_at, updated_at }] }`.
- Mutations: create node and patch node `{ node, reset }`; create edge `{ edge, reset }`; delete edge `{ deleted, reset }`; clip order `{ edges, reset }`; run `{ job, reset }`; cut `{ node, frame_job, reset }`; accept `{ job, node, reset }`; delete node `{ deleted, files, reset }`; cancel answers the job (as before). `reset` = `[{ node_id, cleared: ('output'|'cut')[], cancelled_job_ids }]`, upstream first.
- Errors: 400 for a malformed request or an edge the slot table forbids (wrong source type, missing slot, input target, self, other project); 409 with a Vietnamese message for state conflicts (slot taken, duplicate clip, cycle, missing input or output, empty prompt, no transition, open job, stale variant, delete with open job).
- Media link: `{ kind: 'outfit_upload', id: <input node id> }`, `{ kind: 'outfit_job', id: <job id> }`; `role` is gone.

Decisions taken in this phase:
- A join needs a transition picked on the node before Run (409 otherwise); seeded joins have none.
- An unwired `image` node added from the palette gets SWAP[_BG]; `video` gets DANCE[_BG].
- A clip slot takes at most 100 edges (the worker reads input indexes 0..99).
- `PUT /nodes/:id/cut` with `null` removes the cut and the frame of any frame node.
- The cut response's `reset` lists downstream nodes only; the frame node's own old frame job is replaced by `frame_job`.

Review fixes: the node upload route had no size cap (a route-level multer `limits` replaces the module's whole `limits`), now covered by a 413 test; the cross-project input test planted a key the shape check already refused, now a real upload key of the other project; join staleness compares clips as tuples, not jsonb key order; NUL in a name or prompt is a 400; a failed `storage.put` no longer leaves a partial file; new tests for a concurrent Run that provably overlaps (both requests waiting on the held project lock), an edge change cancelling the target's own open job, and delete cancelling downstream jobs.

Not done, noted for later: `outfit.internal.controller.ts` sets its own multer `limits` and so loses the module's `fields: 20` (pre-existing, low); media links resolve one row per item (pre-existing, fine at ~20 nodes); `src/dashboard/dashboard.media.controller.ts` still mentions `role` in a doc comment (outside this phase's files).

Results: `jest -i test/outfit` 108/108 (graph unit 32, dashboard e2e 56, worker e2e 20); `tsc --noEmit`, `eslint` on the touched files and `npm run build` clean. Not run: other suites, mutation passes (deferred to the end of the plan).



## Prompt revision after completion (2026-12-03; plan only)

The Gen Video choreography in `plan.md` → "Gen Video: dance reference revision" now supersedes the old DANCE / DANCE_BG body. It is based on the three local `dance_ref_*.mp4` references: light outfit-showcase groove, compact hand gestures, small steps and a brief silhouette-showing pivot. The exact-first-frame prefix and studio/background distinction stay intact.

This follow-up is not included in the completed implementation evidence above. Runtime defaults and saved node prompts have not been changed by this plan revision. If implemented later, use the complete prompt and application notes in `plan.md`; live generated-motion verification is recorded in `plan.md` → "Live prompt test" (brown selected, red alternate, blue rejected for first-frame drift). Runtime application remains pending.
