---
title: "Outfit tool: node canvas"
description: "Replace the list-style #/outfit tab with a drag-and-drop node canvas (React Flow). Projects become graphs of input, generate, cut and join nodes; the first segment dances in the character's own outfit."
status: completed
priority: P2
effort: "4d"
branch: short
tags: [feature, frontend, backend, database, api]
blockedBy: []
blocks: []
created: 2026-12-03
---

# Outfit tool: node canvas

## Overview

The `#/outfit` tab built by `plans/261202-1414-dance-outfit-change-tool/` (all 8 phases done, uncommitted) is a fixed list: one card per outfit, in order. This plan replaces that UI with a node canvas, like `~/Data/flowboard/frontend` (React Flow `@xyflow/react` v12), scoped only to the outfit tool. A project becomes a graph: input nodes (the uploaded images), generate nodes with their variants, cut nodes and a join node, wired together. The user can rewire and add nodes.

It also fixes the sequence. The previous chain started with the character already in outfit 1. The right chain is:

```mermaid
flowchart LR
    C[Ảnh nhân vật] --> I0[Gen ảnh START: own outfit]
    B[Ảnh background, optional] -.-> I0
    I0 --> V0[Gen video] --> F0[Cắt frame]
    F0 --> I1[Gen ảnh SWAP]
    O1[Ảnh outfit 1] --> I1
    I1 --> V1[Gen video] --> F1[Cắt frame]
    F1 --> I2[Gen ảnh SWAP]
    O2[Ảnh outfit 2] --> I2
    I2 --> V2[Gen video]
    F0 --> J[Ghép video]
    F1 --> J
    V2 --> J
```

So N uploaded outfits give N+1 dance segments: the original outfit, then outfit 1..N.

Kept as they are: the worker (`services/localization/src/localization/outfit/`), providers, step functions (`run_image`, `run_video`, `run_frame`, `run_concat`), the `provider_task_id` resume, the no-auto-resubmit rules, signed media links, the muse2api service. The worker reads only a job's `kind` and `input`, so it does not change.

## Accepted decisions (from the user, settled)

1. **Node canvas replaces the list tab**, only for the outfit tool. Node types and their Vietnamese labels:
   - inputs: `character` "Ảnh nhân vật", `outfit` "Ảnh outfit", `background` "Ảnh background" (optional);
   - `image` "Gen ảnh": START or SWAP, prompt editable per node;
   - `video` "Gen video": DANCE prompt, editable per node;
   - `frame` "Cắt frame": cut picker on the node;
   - `concat` "Ghép video": hard cut or white flash.
   Each generating node has a Run button ("Chạy"), its list of variants, and a choice of the variant used downstream. The old list UI is removed. Existing test project data may be dropped.
2. **Run per node only.** No chain run. Nothing spends muse.ai credit unless the user presses Run on an image or video node. (Setting a cut still queues its free ffmpeg frame job, as now.)
3. **Sequence**: first segment = the character in her original outfit (START from the character image only, own clothes, neutral pose, 9:16 studio, or the background if given); then cut, SWAP into outfit 1, dance, cut, SWAP into outfit 2, ..., join. A new project is pre-seeded with this chain for its uploaded outfits.
4. **Prompts**: DANCE keeps the "exact first frame" prefix (verbatim, first paragraph of `output/outfit-strong-prompt-261203/dance-strong.txt`); its choreography is revised from the three user-supplied dance references in the "Default prompts" section below (plan revision only; runtime update pending). SWAP also insists on the exact leg and feet stance and the body's position and size in the frame. A START variant for the original outfit (no outfit image). The background variants stay consistent with the plain ones.
5. **Rework only what the graph needs**: jobs reference a node id; the backend validates edges and inputs; downstream reset when an upstream chosen variant or cut changes, with the same rule as now.
6. **Verification**: test only this feature's own code; no regression runs of old suites, no mutation passes. One real end-to-end run through the canvas at the end (Claude in Chrome), each paid call once, results copied to `data/review/` as they finish.

## Design decisions (this plan)

- **Node and edge tables, not a graph JSON column.** `outfit_nodes` and `outfit_edges` rows, with jobs keyed by `node_id`:
  - jobs keep a real foreign key `(project_id, node_id) -> outfit_nodes` and the "one open job" unique index moves to `node_id`, so the database still refuses a second paid job from a double click;
  - a node drag is a one-row `PATCH`, so it cannot overwrite an accept or reset the server wrote at the same time (a JSON document would need versioning for that);
  - `outfit_items` already is a node table in all but name; flowboard stores nodes and edges as rows too.
- **The chosen variant lives on the node** (`output_job_id`), not on the edge (flowboard's edge "variant pin"). One output per node keeps the reset rule identical to today's and makes "what flows downstream" one column.
- **Mode is derived from the wiring.** A `Gen ảnh` node is START when its `subject` input is a character node, SWAP when it is a frame or image node. No mode column.
- **No zustand.** The server is the source of truth and the tab already polls; React Flow runs controlled from the polled graph plus local drag positions.
- **New migration, with backup.** `261202-outfit-projects.sql` is applied on the real lite/Supabase database, so the change is `261203-outfit-node-canvas.sql` + `.down.sql`, applied by `scripts/lite.sh migrate` (which runs `scripts/apply-migrations.sh`: backup, restore check, apply). It deletes the old test projects (user decision); phase 4 deletes them through the old API first so their storage files go too.

## Graph rules (enforced by the downloader, mirrored in the web for previews)

Input slots per node type (edge `slot`), allowed source types, and how many edges:

| Target | Slot | From | Count |
|---|---|---|---|
| `image` | `subject` | `character` (START), `frame` or `image` (SWAP) | exactly 1 |
| `image` | `outfit` | `outfit` | 0 or 1 |
| `image` | `background` | `background` | 0 or 1 |
| `video` | `image` | `image` | exactly 1 |
| `frame` | `video` | `video` | exactly 1 |
| `concat` | `clip` | `frame` (clip trimmed at its cut) or `video` (full clip) | 2 or more, ordered |

- No cycles, no self edge, both ends in the same project. Input nodes have no input slots.
- **Provider inputs** keep today's order: image `[subject, outfit?, background?]`, video `[image]`, frame `[video]`, concat clips in edge order.
- **A node's output**: an input node's upload; otherwise the `done` job in `output_job_id` (for `frame`, the frame job of the current cut).
- **Run** (`image`, `video`, `concat`) needs every required slot wired, every source with an output, a non-empty prompt (`image`, `video`), and no open job on the node (409 otherwise).
- **Choose a variant** (accept): the job is `done`, belongs to the node, and its frozen inputs equal the node's current inputs (an older variant is 409, as now).
- **Downstream reset.** When a node's output changes (another variant chosen, cut changed, frame job of a new cut), every node downstream of it loses its chosen variant (and a `frame` node its cut), and their open jobs are cancelled. When a node's inputs change (edge added, removed or reordered into it), the node itself is reset too, then everything downstream. A prompt edit or a node drag resets nothing. Job history stays. The response lists what was reset, as today.
- **Delete node**: refused (409) while the node has an open job; otherwise removes the node, its edges and its jobs' files, and resets what was downstream.

## Default prompts

Kept verbatim from `plans/261202-1414-dance-outfit-change-tool/plan.md`: START, START_BG (outfit given on a START node). The original plan's changes were implemented in `services/downloader/src/outfit/default-prompts.ts`. The DANCE / DANCE_BG revision below supersedes their old choreography in this plan; it has not yet been applied to runtime defaults or saved node prompts. Other prompts remain as implemented:

### Gen Video: dance reference revision (2026-12-03)

Reference sources (local files supplied by the user), inspected as chronological frame sequences at 0.5 s intervals, plus 0.25 s intervals over the ending:

| Reference | Approx. visual evidence | Movement to carry into the prompt |
|---|---|---|
| `/Users/vietphung/Downloads/dance_ref_1.mp4` (17.18 s) | Around 3–6 s: one hand on the hip, palm-up gestures, pointing and small bounces. Around 9–11 s: presenting palms and a turn showing the outfit from behind. Ending: angled fashion pose and a small gesture near the face. | Playful hand-led groove, small weight shifts, a brief outfit-showing pivot. |
| `/Users/vietphung/Downloads/dance_ref_2.mp4` (16.30 s) | Around 4–7 s: bent elbows, small fist pulses and palms turned up/down. Around 8–10 s: short steps and a turn with skirt movement. Ending: palms open, angled pose and a bent-knee heel lift. | Soft knee bounce, compact arm motions, light footwork, natural fabric response. |
| `/Users/vietphung/Downloads/dance_ref_3.mp4` (16.42 s) | Around 4–7 s: one hand near the face, the other near the hip, small wrist/pointing gestures. Around 8–12 s: gentle steps, swaying long skirt and a turn. Ending: hands brought toward the upper chest with a smile. | Relaxed upper-body rhythm, cute expressions, gentle skirt sway and a simple finish. |

Creative direction: a cheerful, casual outfit-showcase dance for a short vertical social video. Keep the movement compact and readable so the outfit stays visible. The reference edits contain outfit changes, text, bags and room interiors; these are not instructions to generate those elements. Preserve the actual input image's person, clothes, accessories and scene. The 8-second choreography below is a new synthesis of the references, not a frame-for-frame recreation or a measured music transcription.

**DANCE** — complete copy-ready prompt for the studio variant. Keep its first paragraph verbatim:

```text
Image-to-video. The attached image is the EXACT first frame of the video. Frame 0 must be identical to the attached image: same pose (keep her arms exactly where they are in the image), same body position and size in the frame, same camera framing, same outfit, same background and lighting. Do not redraw, re-pose, re-center or reframe her. Start the motion directly from this exact pose.

The woman performs a cheerful, playful outfit-showcase dance, like a casual vertical fashion video. Her groove is light and relaxed: soft knee bounces, small side-to-side weight shifts, gentle hip sways and alternating shoulder dips. Her hands lead the dance with compact, expressive gestures around waist, chest and cheek height. She smiles naturally and looks toward the camera, with small head tilts. Keep her torso and outfit clearly visible between gestures.

Choreography for an 8-second clip, flowing continuously:
0-2s: ease naturally out of the exact starting pose into a soft knee bounce. Shift weight left and right with tiny step-touches; bend the elbows and add small alternating hand pulses near the waist and chest.
2-4s: keep the same gentle groove. Rest one hand briefly on the hip while the other turns palm-up as if presenting the outfit, then makes a small pointing gesture beside the cheek. Switch hands smoothly with a playful shoulder dip and head tilt.
4-6s: take two small steps in place and pivot into a three-quarter side view to show the outfit's silhouette, then return to face the camera. Feet, knees, hips and shoulders turn together naturally; hair and fabric follow softly with the motion.
6-8s: face the camera with two small weight shifts and open both palms briefly near the waist. Bring the hands loosely together at the upper chest, finish with a smile and a relaxed stance, and let the motion settle during the final half-second. Reach this pose through continuous movement, without snapping into it.

Keep the movement small and buoyant throughout: no large jumps, deep squats, high kicks, wide arm swings, dramatic body rolls, forceful hair flips or repeated fast spins. Stay near the starting floor position with only short steps; keep the entire body, hands and feet visible inside the frame.

Camera: locked-off static shot, eye level, vertical 9:16, preserve the starting camera framing, no zoom, pan, tilt, tracking or cuts.

Setting: plain seamless light-gray studio backdrop with a soft vignette and a soft floor shadow, soft even lighting, no props.

Style: photorealistic. Keep the same face, identity, hairstyle, garments and any existing accessories throughout. Preserve garment colours, patterns, length and construction. Natural anatomy, correct hands and fingers, grounded foot contact, believable weight shifts and subtle fabric and hair movement. No outfit changes, added accessories, new people, text, logos, transition effects, morphing or motion glitches.

Audio: quiet room tone only, no music, no speech. The dance should have a steady internal rhythm even without a soundtrack.
```

**DANCE_BG** — use the complete DANCE prompt above, replacing only the `Setting:` paragraph with this exact paragraph. Keep the first-frame prefix and all choreography, camera, identity and audio instructions identical:

```text
Setting: exactly the background shown in the starting frame, unchanged for the whole video, no new props or people, lighting consistent with the scene. Preserve the scene's perspective, background objects and floor, with a natural contact shadow under her feet.
```

The timing describes one 8-second segment, not the full 16–17-second reference montage. If another duration is selected, compress or stretch the same four movement phrases across the clip and keep the settling pose in its final half-second. Frame 0 always takes precedence over the first dance gesture; do not move her hands into a preparatory pose before starting.

**Application status / follow-up:** this request updates the plan only. When implementing, replace the old DANCE / DANCE_BG body in `default-prompts.ts` with the text above, preserving the prefix and default-selection rules. Existing nodes retain their saved prompts; applying a new default to one requires the node's "Prompt mặc định" action and saving it. Do not overwrite existing node prompts automatically. Live visual verification was subsequently run at the user's request; results are recorded below. Runtime defaults and existing node prompts remain unchanged.

### Live prompt test (2026-12-03)

At the user's request, generated three studio clips with the exact DANCE prompt above using the existing `outfit_spike.py` / `run_video` / muse2api path. Inputs were the three existing images in `data/review/outfit-canvas-261203/`; no new image generation or change to saved canvas nodes. Four explicit submissions: three succeeded, one failed with `no_account_available`. Confirmed that failure by GET, then submitted the blue test after the brown job finished; no unknown task was resubmitted.

- **Selected: brown outfit** — `data/review/dance-prompt-261203/v1-brown/video.mp4`. Light knee/shoulder groove, compact gestures, clear outfit-showing pivot and a natural finishing pose. Closest of the three to the intended reference style.
- **Alternate: red outfit** — `v1-red/video.mp4` in the same folder. Good light groove, but slower start and less faithful finishing pose.
- **Rejected for continuity: blue outfit** — `v1-blue/video.mp4`. Light dance, but the first frame rescales/reposes the person and changes the vignette visibly.

All outputs decode successfully, 720×1280 at 24 fps, 8.000 s (red/brown) and 8.042 s (blue). Inspected 64 timestamped motion samples per clip at 8 fps, actual frame-0 comparisons, and enlarged face/hand samples for the selected brown clip. The prefix does not guarantee an identical first frame: even the selected clip regenerates details. The choreography is approximate, and background/skirt inputs and audio listening were not tested. No prompt wording was changed after this run; the selected result is satisfactory for the requested dance style, with the first-frame limitation retained explicitly.

Exact prompt, logs, motion sheets, frame comparisons and full assessment: [live review](../../data/review/dance-prompt-261203/review.md). Runtime defaults have not been updated.

**SWAP** = the old SWAP plus, at the end:

> Keep her exact leg and feet stance from the first image: which leg is in front, whether her legs are crossed or apart, the angle of each foot and where her feet touch the floor. Do not move, recenter, rescale or reframe her: her head, hips and feet stay at the same places in the frame as in the first image.

**SWAP_BG** = the old SWAP_BG plus the same two sentences.

**START_ORIGINAL** (new; input `[character]`):

> Take the woman from the image [Image #1] exactly as she is, in her own outfit from that image, unchanged: same garments, colours, fabric and details. Show her standing in a relaxed neutral pose facing the camera, full body visible from head to feet, vertical 9:16, plain seamless light-gray studio backdrop with a soft vignette and soft floor shadow, soft even lighting. Keep her face, identity, hairstyle and outfit exactly as in the image. Photorealistic.

**START_ORIGINAL_BG** (new; inputs `[character, background]`):

> Take the woman from the first image [Image #1] exactly as she is, in her own outfit from that image, unchanged: same garments, colours, fabric and details. Show her standing in a relaxed neutral pose facing the camera in the place shown in the second image [Image #2], full body visible from head to feet, vertical 9:16. Use the second image as the background exactly: same place, perspective, colours and lighting, with a natural contact shadow under her feet and lighting on her that matches the scene. Keep her face, identity, hairstyle and outfit exactly as in the first image. Photorealistic.

Which default a node gets: `image` with a character subject → START_ORIGINAL[_BG] without an outfit edge, START[_BG] with one (`_BG` when a background edge is wired); `image` with a frame or image subject → SWAP, or SWAP_BG when the project has a background node; `video` → DANCE, or DANCE_BG when the project has a background node. The node's "Prompt mặc định" button fills it for the current wiring; seeding fills it at creation.

## Pre-seeded graph (new project with N outfits)

Inputs: `character`, `outfit` 1..N, `background` if uploaded. Segment 0: `image` (START_ORIGINAL[_BG], subject = character, background = background) → `video` → `frame`. Segment k = 1..N: `image` (SWAP[_BG], subject = frame k-1, outfit = outfit k) → `video` → `frame` (none on the last segment). `concat` with clips frame 0..N-1, then video N (full clip; wire it through a frame node to trim the end). Laid out left to right, one column per segment, rows image / video / frame.

## Phases

| # | Phase | Status |
|---|-------|--------|
| 1 | [Graph schema and migration](./phase-01-graph-schema-and-migration.md) | Done |
| 2 | [Graph API, rules and prompts](./phase-02-graph-api-rules-and-prompts.md) | Done |
| 3 | [Node canvas tab](./phase-03-node-canvas-tab.md) | Done |
| 4 | [Deploy, real end-to-end run and docs](./phase-04-deploy-real-run-and-docs.md) | Done |

Sequential: 1 → 2 → 3 → 4. Phase 3 can start on its pure graph helpers (`graph.ts`) while phase 2 is in review, against the response shapes fixed in phase 2's file.

## File ownership

| Phase | Owns |
|---|---|
| 1 | `services/downloader/migrations/261203-outfit-node-canvas{,.down}.sql`, `services/downloader/src/db/schema.ts` (outfit tables), `scripts/apply-migrations.sh`, `scripts/migration-evidence.sql`, `scripts/tests/apply-migrations.test.sh`, `services/downloader/test/db/outfit-node-canvas-migration.spec.ts`, drift gate files (`test/db/schema-migration.spec.ts`, `test/support/db.ts`) |
| 2 | `services/downloader/src/outfit/*`, the outfit kinds in `services/downloader/src/dashboard/{dashboard.schemas,media-token,dashboard.media}.ts`, `services/downloader/test/outfit/*` |
| 3 | `services/web/src/outfit/*`, the outfit part of `services/web/src/api/client.ts`, `services/web/package.json` + lockfile (`@xyflow/react`), `services/web/src/App.tsx` only if the route changes |
| 4 | `docs/admin-dashboard.md` ("Đổi trang phục"), the plan's results, `data/review/` |

## Non-goals

- No change to the worker, providers, step functions, muse2api or the media-link signing.
- No automatic chain run, no "run all downstream", no auto-retry of paid work.
- No canvas for any other tab; no shared canvas library.
- No migration of the old test projects' data.
- No replace-upload on an input node (add a new input node and rewire instead).
- No Veo provider, no Temporal.

## Success Criteria

- [x] A new project opens on the canvas pre-seeded with the original-outfit segment plus one segment per uploaded outfit and a join node.
- [x] Every node can be added from the palette, wired, unwired, moved and deleted; invalid wires are refused by the canvas and by the server.
- [x] Run, variant list, choose variant and cancel work per node; nothing paid starts without a Run press.
- [x] Choosing another variant, changing a cut or rewiring resets exactly the downstream nodes, with a confirm dialog listing them first.
- [x] The real run (character + 2 outfits) goes original outfit → outfit 1 → outfit 2 through the canvas, each paid call once, joined mp4 downloaded, results in `data/review/`.
- [x] New migration applied on the lite database with a verified backup.

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| React Flow needs `ResizeObserver` and layout APIs that jsdom lacks | Canvas tests crash | Stub them in an outfit test helper; test node cards and `graph.ts` directly, the canvas with one smoke test. Real behaviour is checked in phase 4 in Chrome. |
| The migration drops columns the deployed `nest` image still reads | Old `nest` errors between migrate and rebuild | Deploy order in phase 4: delete test projects, migrate, rebuild `nest` and `web` at once. The worker needs no restart. |
| Muse.ai still ignores "exact first frame" sometimes | Pose jump at a join | The strong prefix was tested live and held. The variant list lets the user re-run one video node. |
| Large graphs on the canvas | Slow polling or rendering | A project is ~10-20 nodes; one `GET` returns the whole graph, as today. |

## Unresolved questions

- START_ORIGINAL and START_ORIGINAL_BG wording above is a draft by the planner (not live-tested). It is a per-node default the user can edit; confirm or edit it before or during the phase 4 run.
