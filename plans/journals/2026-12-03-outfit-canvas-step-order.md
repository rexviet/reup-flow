---
title: "Outfit canvas: readable step order"
date: 2026-12-03
summary: "The outfit canvas gained a 'Sắp xếp lại' auto-layout, step-based seeded positions for new projects and a 'Bước N' badge on every work node. The first browser run showed a finished Gen ảnh card taller than the 300 px seeded row, so the row grew to 360. Review found that dragging a node could renumber the steps, and that the fake server had hidden this from the tests."
---

# Outfit canvas: readable step order

## What happened
- `services/web/src/outfit/layout.ts` (new) holds `arrangeGraph`, a pure layered layout. Columns come from longest-path layering over the wires. A node with no inputs (an upload, a loose node) moves to the column just before its nearest consumer, so an outfit sits beside the frame whose image it feeds. A column stacks nodes without inputs first, then by the average height of their inputs, with ties broken oldest node first, then by id (`byCreation`). It never reads current positions, so a second click changes nothing. Measured card sizes set column widths and row heights; unmeasured cards use 288 x 300.
- The "Sắp xếp lại" button sits beside the palette. It saves through the existing `move` (one PATCH per moved node, since there is no batch route) without a confirm, because a move resets nothing. It fits the view in an effect that runs after the commit, when React Flow already has the new positions.
- `graph.ts` `stepNumbers` numbers the work nodes in topological order, with ties broken by `byCreation`. It reuses `ordered`, which now takes an optional tie comparator. The server's reset order is unchanged.
- `seedGraph` now lays new projects on a grid: inputs on row 0, then image, video and frame rows, segment k in column k+1. The character is in column 0 at image height, with the background above it. Outfit k sits on the input row of column k, one column left of the image it feeds. The join is at the far right. Existing projects are not migrated. The web fake server mirrors the grid.

## Decisions
- The arranged layout is one long chain (character, image, video, frame, image, ...). This is the left-to-right layering the user approved. The seeded grid stays the compact form. Stacking a segment into one column would have needed a domain-aware layout rather than a generic one.
- The fit animation (`duration`) was dropped. In jsdom, d3's transition wrote NaN into SVG attributes. Dropping it is simpler than guarding a test-only artifact.
- `SEED_ROW` went from 300 to 360. The headless-Chrome run measured a Gen ảnh card with one finished variant at 304 px, and it overlapped Gen video 1.

## Verification
- Tests were written first: they failed on the old seed and on the missing `stepNumbers`. The final counts are `vitest run src/outfit` 49/49 and `jest test/outfit/outfit-graph.spec.ts` 33/33. Web typecheck, lint and build pass, as does downloader tsc and eslint on the touched files. The outfit e2e specs were not run: they default to the real local Postgres.
- Mutation pass over the new guards (16 mutants: layering, column order, ties, row and column advance, step filter and tie, badge, skipping unmoved nodes, re-enabling after a failed save, seed rows and columns). All were killed. One survived at first: column width was not exercised because every test card was narrower than the default. A 560 px card was added to the test sizes.
- Browser check: a scratch Vite server on 5199 and headless Chrome against the fake server, with a 3-outfit project with background and some finished work, plus a user-edited variant. The seeded graph had no overlaps; its 7 non-rightward wires are the in-column image to video and video to frame wires. After "Sắp xếp lại" there were no overlaps and every wire ran left to right. Both processes were stopped.

## Review
- **Steps renumbered on a drag (fixed).** Ties first followed the server's node list. The server sorts that list by `created_at, x, y, id`, and a seeded project's nodes share one `created_at`, so where the wires left a tie, dragging a seeded node renumbered "Bước N". The fake server gave every node its own timestamp and listed nodes in insertion order, so the tests could not see it. Ties now use `byCreation` in both `stepNumbers` and the layout. The fake server now gives seeded nodes one timestamp and lists nodes the way the real server does. New tests drag nodes and require the numbers and the arrangement to stay the same. Each was red-checked against the list-order tie.
- **Drag during an arrange save (fixed).** A drop saved while the arrangement was still saving could land on the server before or after it, leaving the screen and the server disagreeing. While arranging, nodes cannot be dragged, and the canvas counts as busy, so card actions, the palette and the Delete key wait. The button stays off while any position save is in flight. A test holds the save open, checks that everything is disabled, then refuses the save and checks that the cards go back.
- **Left as is.** Node names ("Gen ảnh 2") still count left to right, so arranging can rename nodes; the docs now say so. The "Bước N" badge is not part of the card's accessible name, because the tests look cards up by name.
- Final counts after the fixes: `vitest run src/outfit` 51/51 and the downloader graph spec 33/33. Web lint and build, and downloader tsc and eslint, are clean. The 5 extra mutants on the fixes were all killed.
