---
title: "Outfit node canvas: the canvas tab"
date: 2026-12-03
summary: "The #/outfit project page is now a React Flow canvas over the server's graph, with reset previews before every resetting action and Run as the only paid path. The first screenshot showed cards twice as tall as the seeded rows; review found actions that could overlap and a rollback test that could not fail."
---

# Outfit node canvas: the canvas tab

## What happened
Implemented phase 3 of `plans/261203-1444-outfit-node-canvas/` in `services/web/src/outfit/`.
- `graph.ts` mirrors the server's rules as pure functions. It covers the slot table and `canConnect` (including the cycle check), the START/SWAP mode, the default prompt for the current wiring, why Run is disabled, stale variants and the reset preview.
- Stale variants are found from the storage keys frozen in each job: an upload key names its input node and an output key names its job. The node view carries no keys, so this was the only way.
- `OutfitCanvas.tsx` runs a controlled `ReactFlow` from the polled graph. It confirms before every action that resets work, shows the server's reset list afterwards, and handles every delete through `onBeforeDelete`, which always refuses the local delete.
- `OutfitNode.tsx` is one card for every node type. `AddNodePalette.tsx` and `PromptPanel.tsx` are new, `useOutfitGraph.ts` replaces the old hook, and the old list components are gone.
- `fake-outfit-server.ts` was rewritten to the graph rules. It keeps its own copy of the slot table so the tests do not check the canvas against itself.
- Tests drive the real canvas in jsdom. The browser features it lacks (`ResizeObserver`, `DOMMatrixReadOnly`, element sizes, `getBBox`) are stubbed in `react-flow-test-stubs.ts`, not in the global setup. With element sizes stubbed, React Flow treats nodes as measured and stops hiding them, so role queries work: 37 tests.

## Decisions
- **Prompts in a panel, not on the card.** The server seeds rows 300 px apart. The first headless-Chrome screenshot showed image cards with an inline prompt and a variant grid about twice that tall, overlapping the video row. Cards are now compact: a two-line prompt preview, a sideways strip of variant thumbnails (the full picture opens in a new tab), and capped images.
- **The canvas is its own chunk.** React Flow pushed the dashboard bundle past 500 kB. `OutfitPage` lazy-loads the canvas. The app has no error boundary, so a chunk that fails to load shows a message instead of a blank page.
- **One action at a time.** A dropped wire, the Delete key and a picked file have no button to disable. `perform` refuses a second action while one is running, and the Delete key is off while busy or while a panel or dialog is open.
- **Provider selection left the UI.** It was in the old prompt editor. Only `muse2api` exists; the client call stays.

## Review findings worth remembering
- **A rollback test that could not fail.** The test made a position save fail by deleting the node from the fake server, and the reload then dropped the local position for a node that no longer existed. It now uses a 500 for a node that still exists. It went red with the rollback removed and green with it restored; the Delete-key test passed the same check.
- **React Flow's Delete key listens on the whole document** and only skips key presses typed into inputs. Clicking a card button selects the node, so Backspace on a panel button, or on the confirm dialog's focused "Hủy", started a node delete. It also silently answered the open confirm with "no".
- **Errors under an overlay.** A refused prompt save wrote its error to the header, under the full-screen panel. The panel now shows the error itself.
- The reviewer confirmed that request bodies match the server's strict schemas, that the reset preview picks the same nodes in the same order, and that only "Chạy" reaches `/run`.

## Results
- `vitest run src/outfit`: 37/37.
- `tsc --noEmit`, `pnpm lint` and `pnpm build` are clean, and `MUSE2API` does not appear in `dist`.
- Visual check: a scratch Vite config plus headless Chrome on port 5199, using the fake server and a 2-outfit graph with a background. The server was stopped afterwards.
- Not run: the other web suites and the mutation passes, which are deferred to the end of the plan.

## Next steps
- Phase 4: in Chrome, check what jsdom cannot drive:
  - drawing a wire between handles, and the confirm that follows;
  - dragging a node and seeing x/y saved;
  - a refused wire not being drawn.
- Known and left as they are:
  - two quick moves of the same node can reach the server out of order;
  - focus does not return to the card when a panel closes.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
