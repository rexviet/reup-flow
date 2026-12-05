---
phase: 3
title: "Phase 3: Node canvas tab"
status: done
priority: P2
effort: "1.5d"
dependencies: [2]
---

# Phase 3: Node canvas tab

## Goal

Replace the list view of `#/outfit/<projectId>` with a React Flow canvas: one card per node with handles per input slot, wires the user can draw and delete, a palette to add nodes, Run / variants / choose / cancel on generating nodes, the cut picker on frame nodes, and the join on the concat node.

## Context

- Current tab: `services/web/src/outfit/` (`OutfitPage.tsx` list + create form, `OutfitProject.tsx`, `OutfitItemCard.tsx`, `CutPicker.tsx`, `PromptEditor.tsx`, `useOutfitProject.ts` polling every 3 s while a job is open, `workflow.ts` reset previews and stale variants, `fake-outfit-server.ts` stateful fake `fetch`). Phase 7 notes of the old plan hold the details worth keeping: frame-middle cut times, stale-variant detection from output keys, link caching and renewal, muse.ai dead-session hint, `?download=1`.
- Reference (read only, do not copy its Google Flow or extension parts): `~/Data/flowboard/frontend/src/canvas/Board.tsx` (controlled `ReactFlow` with `applyNodeChanges`/`applyEdgeChanges`, deletes driven by `onNodesChange`/`onEdgesChange` `remove` changes, `onConnect`, `screenToFlowPosition`), `NodeCard.tsx` (one component for all types, `Handle` per side), `AddNodePalette.tsx`, `VariantEdge.tsx`, `src/store/board.ts` (debounced position persist on drag).
- API shapes: phase 2 routes. Client: `services/web/src/api/client.ts` (outfit section from line ~357).
- Vietnamese UI strings; reuse the existing ones ("Cắt thẳng", "Chớp trắng", "Ghép video", ...).

## Files to Create / Modify

- Modify: `services/web/package.json` + lockfile: add `@xyflow/react` ^12 (`pnpm --filter web add @xyflow/react`). No zustand.
- Modify: `services/web/src/api/client.ts` (outfit types and calls for the phase 2 routes; drop the item calls)
- Modify: `services/web/src/outfit/OutfitPage.tsx` (list + create form: unchanged inputs, opens the canvas after create; form text says the first segment keeps her own outfit)
- Keep and reuse: `CutPicker.tsx` (opened from the frame node in a panel, it does not fit a small card)
- Create: `OutfitCanvas.tsx` (ReactFlow, Background, Controls, MiniMap; `isValidConnection` from `graph.ts`; connect → `POST edges`; remove changes → `DELETE` after the reset confirm; drag stop → `PATCH x,y`)
- Create: `OutfitNode.tsx` (card for every type: header with type label and START/SWAP badge, input handles named by slot, output handle; input nodes show the image; generating nodes show prompt editor with "Lưu prompt" and "Prompt mặc định", "Chạy", running state with elapsed time, error text, variants list with "Dùng bản này" and the chosen one marked, stale variants disabled with the reason, "Huỷ" on an open job; frame node shows the cut and the extracted frame and opens `CutPicker`; concat node shows ordered clips with up/down, transition choice, Run, result player and download)
- Create: `AddNodePalette.tsx` ("Thêm node": the 7 types; input types ask for a file)
- Create: `graph.ts` (pure: slot table and `canConnect`, mode label, `descendants`, `previewReset(action)`, stale variant check, `missingInputs(node)` for a disabled Run button's reason)
- Create: `useOutfitGraph.ts` (replaces `useOutfitProject.ts`: load, poll 3 s while any job is open, refresh after each action, keep local drag positions until the server echoes them)
- Rewrite: `fake-outfit-server.ts` to the graph rules (same idea as today: one stateful fake, not mocked hooks)
- Delete: `OutfitProject.tsx`, `OutfitItemCard.tsx`, `PromptEditor.tsx`, `workflow.ts`, `useOutfitProject.ts` and their tests
- Create tests: `graph.test.ts`, `OutfitNode.test.tsx`, `OutfitCanvas.test.tsx` (smoke), update `OutfitPage.test.tsx`, keep `CutPicker.test.tsx`; stubs for `ResizeObserver`/`DOMMatrixReadOnly` in an outfit test helper, not the global setup

## Behaviour

- Projects open on the seeded graph, laid out by the server's x/y; `fitView` on first load.
- Nothing paid starts without a click on "Chạy" on an image or video node. The canvas never chains runs.
- Every action that resets work (choose another variant, set or change a cut, add/remove/reorder an edge into a node with outputs downstream, delete a node) shows a confirm dialog listing the affected nodes from `previewReset`; cancel sends nothing. After the action, show the server's `reset` list.
- An invalid wire is not drawn (`isValidConnection`); a server 409 still shows its reason.
- Signed media links as today (`/media-links/outfit` with the new `outfit_upload` shape), renewed before expiry.

## Tasks & Steps

1. Add the dependency and the React Flow stylesheet import in `OutfitCanvas.tsx`.
2. Client types and calls.
3. `graph.ts` + `graph.test.ts` first (slot rules, cycle refusal, reset preview, stale variants, mode label).
4. `useOutfitGraph`, `OutfitNode`, `AddNodePalette`, `OutfitCanvas`, then wire `OutfitPage`.
5. Rewrite the fake server; tests:
   - create sends files in order and opens the canvas with the seeded nodes (original segment + 2 outfits + join);
   - `canConnect` refuses each wrong pair and a cycle;
   - Run calls `POST /nodes/:id/run` once per click and is disabled with the reason when an input is missing;
   - choose variant: confirm lists the downstream nodes; cancel sends nothing; confirm calls accept and shows the server's reset list;
   - prompt save and "Prompt mặc định" fill the default for the current wiring;
   - frame node: cut picker sends frame-middle seconds; the extracted frame appears when its job is done;
   - concat: clip reorder calls `PUT /nodes/:id/clips`; transition choice is sent with Run; download link uses `?download=1`;
   - a failed job shows the provider's error and the cookie hint for a dead session;
   - canvas smoke: renders nodes and edges from the fake server with the stubs.
6. Visual check with the fake server in a scratch Vite config (as the old phase 7 did): screenshot the seeded canvas.

## Verification

- `pnpm --filter web test -- src/outfit`
- `pnpm --filter web lint` and `pnpm --filter web build`
- The built bundle still has no muse2api URL or key name (`rg -n "MUSE2API" services/web/dist` empty)

## Success Criteria

- Every step of the corrected sequence can be done on the canvas, without curl.
- Old list components are gone; `#/outfit` and `#/outfit/<uuid>` still route to the tab.
- Tests above pass; no global test setup changed.

## Implementation status (2026-12-03)

Done. `#/outfit/<id>` is a React Flow canvas (`@xyflow/react` 12.12.1) over the server's graph; the old list components and their tests are deleted. Not deployed (phase 4).

- Files (`services/web/src/outfit/`): `graph.ts` (pure rules: slot table and `canConnect` with cycle refusal, START/SWAP mode, default prompt for the wiring, `missingInputs`, stale variants from frozen storage keys, `previewReset` in the server's upstream-first order), `useOutfitGraph.ts` (3 s poll while a job is open, signed media links, dropped positions kept until the server echoes them), `OutfitCanvas.tsx`, `OutfitNode.tsx`, `AddNodePalette.tsx`, `PromptPanel.tsx`, rewritten `fake-outfit-server.ts`, `react-flow-test-stubs.ts`; `OutfitPage.tsx` lazy-loads the canvas. Outfit sections of `src/api/client.ts` and `src/api/types.ts` rewritten for the phase 2 routes. The outfit types live in `types.ts`, which the ownership table did not list; only its outfit section changed.
- Decisions: prompts are edited in a panel over the canvas, not on the card (the seeded rows are 300 px apart and a long prompt does not fit; the first screenshot showed overlapping cards). Variants are a sideways strip of small thumbnails (full picture opens in a new tab). Deletes go through `onBeforeDelete`, which always refuses the local delete and sends the request after the confirm. One action at a time (`perform` refuses a second one; Delete key and new wires are off while busy or while a panel or dialog is open). The canvas is its own chunk (225 kB) so the dashboard bundle stays under 500 kB, with a message if the chunk fails to load. The project's provider fields are no longer editable in the UI (only `muse2api` exists; `patchOutfitProject` is kept in the client).
- Review fixes: busy guard on every action path, Delete key off under overlays, prompt save errors shown in the panel (and `maxLength` 20 000), drag filter compares with the unsaved drop, a failed multi-delete still reports what earlier deletes reset, ✕ disabled on a node with an open job, Escape and initial focus on both panels, a vacuous rollback test replaced (red-checked along with the Delete-key test), new tests for the reorder confirm on a chosen join and for `previewReset` against the fake server's `reset`.
- Not covered by jsdom tests (check in Chrome in phase 4): drawing a wire by dragging between handles (`onConnect` and its confirm), dragging a node (drop saves x/y; a poll does not pull it back), `isValidConnection` refusing a wire on screen (`canConnect` itself is unit-tested).
- Left as is: two quick moves of the same node can land out of order on the server (screen and server disagree until reload; low); focus does not return to the card button when a panel closes.
- Results: `vitest run src/outfit` 37/37 (graph 12, node 12, canvas 4, page 5, cut picker 4); `tsc --noEmit`, `pnpm lint`, `pnpm build` clean; `rg MUSE2API services/web/dist` empty. Visual check: the seeded 2-outfit + background graph rendered with the fake server in a scratch Vite config and headless Chrome. Not run: other web suites, mutation passes (deferred to the end of the plan).

