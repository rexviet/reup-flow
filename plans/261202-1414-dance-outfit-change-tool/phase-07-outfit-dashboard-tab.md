---
phase: 7
title: "Phase 7: Outfit dashboard tab"
status: done
priority: P2
effort: "1d"
dependencies: [2, 5]
---

# Phase 7: Outfit dashboard tab

## Goal

Add the `#/outfit` tab to the dashboard, where the user creates a project, reviews every step, picks cut points on a video with a frame preview, and joins and downloads the result.

## Context

- Routing is hash based, with no router library: `services/web/src/App.tsx` (`routeFromHash` and the `Page` switch) and `services/web/src/components/AppShell.tsx` (the `Route` union and `navEntries`).
- API calls go only through `request<T>()` in `services/web/src/api/client.ts`, which sends `X-Api-Key`.
- Media: `useMediaLinks` (`services/web/src/dashboard/useMediaLinks.ts`) renews signed links before they expire. `VideoPlayer.tsx` plays them.
- The closest self-contained tab is `services/web/src/products/` (`ProductsPage.tsx`, `MatchReview.tsx`, with its own tests).
- Tests use Vitest and Testing Library (`services/web/src/test/setup.ts`).

## Files to Create / Modify

- Modify: `services/web/src/App.tsx`, `services/web/src/components/AppShell.tsx` (route `outfit`, `#/outfit` and `#/outfit/<projectId>`)
- Modify: `services/web/src/api/client.ts` (typed calls for the routes in phase 2; multipart create)
- Create: `services/web/src/outfit/OutfitPage.tsx`: project list and a "New project" form
- Create: `services/web/src/outfit/OutfitProject.tsx`: the step view
- Create: `services/web/src/outfit/OutfitItemCard.tsx`: one outfit, with its image variants, video variants and cut
- Create: `services/web/src/outfit/CutPicker.tsx`: video, scrubber, step one frame back or forward (1/24 s), preview of the current frame, "Set cut here"
- Create: `services/web/src/outfit/PromptEditor.tsx`: the project's three prompts and the providers
- Create: `services/web/src/outfit/useOutfitProject.ts`: loads the project and polls every 3 s while any job is open
- Create: tests next to each component (`*.test.tsx`)

## Screens

**New project.** A name, the character image, an optional background image, and the outfit images in a reorderable list with thumbnails. Create uploads everything in one multipart call. The form says that a background switches the project to the background prompt set.

**Project view.** One card per outfit, in order. Each card shows:
- Image section: the variants as thumbnails, the accepted one marked; "Generate" or "Regenerate"; a running job shows a spinner and the elapsed time; a failed job shows the error from the provider.
- Video section, unlocked after an image is accepted: the variants as players, and accept or regenerate.
- Cut section, unlocked after a video is accepted: `CutPicker`. Once the frame job is done, the extracted frame is shown next to the next outfit's image section as its input. On the last card the cut is optional and labelled "Trim end".
- A card is locked until the previous card has a cut frame.

Before an action that resets downstream work (phase 2 rules), a confirmation lists what will be reset.

**Join.** Enabled when every card is ready. Pick "Hard cut" or "White flash", start the concat, then play and download the result.

**Prompt editor.** A collapsible panel with the three prompts and the provider dropdowns. Saving affects new jobs only, and the panel says so.

## Cut picker details

- Use `<video>` with `currentTime` stepping by 1/24 s and a range input bound to it. Pause on scrub.
- The preview is the paused video frame itself. The authoritative frame is the one the worker extracts; show it as soon as the frame job is done, so the user sees exactly what the next step will use.
- Display the time with two decimals and as a frame number.

## Tasks & Steps

1. Add the route and the nav entry.
2. Add the client functions and types, matching the phase 2 response shapes.
3. Build the components in the order: page, project, item card, cut picker, prompt editor.
4. Tests (render with a fake `fetch` that keeps project state across calls, not a mocked hook):
   - creating a project sends the files in the order shown, with and without a background;
   - a card stays locked until the previous cut frame exists;
   - accept and regenerate call the right endpoints, and the variant list updates after polling;
   - the downstream-reset confirmation appears and cancelling sends nothing;
   - the cut picker steps by one frame and sends the chosen seconds;
   - a failed job shows the provider's error text;
   - join stays disabled until every card is ready.
5. Visual check in the running dashboard (the `run` skill or `pnpm --filter web dev`): screenshot the new tab with a project that has finished jobs.

## Todo

- [x] Route `outfit` (`#/outfit`, `#/outfit/<uuid>`) and the nav entry "Đổi trang phục"
- [x] Client functions and types for every phase 2 route; multipart create (`outfits` repeated in order); outfit media links
- [x] `OutfitPage`, `OutfitProject`, `OutfitItemCard`, `CutPicker`, `PromptEditor`, `useOutfitProject` (+ `workflow.ts` for the derived rules)
- [x] Tests against a stateful fake `fetch` (`fake-outfit-server.ts`, which applies the server's rules): all seven cases above, plus stale variants, locked sections, link caching, prompt patching (18 tests)
- [x] Visual check (fake API in a scratch Vite config, not the live stack: the running `nest` container predates the outfit module)
- [x] Code review, findings fixed (see notes)
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

For phase 8:
- **nginx.** The built image proxies through `services/web/nginx.conf`, whose 1 MB default body limit would refuse the create call. An exact `location = /api/dashboard/outfit/projects` sets `client_max_body_size 450m` (raise it with `OUTFIT_UPLOAD_MAX_BYTES`) and streams the request. Rebuild the `web` image for phase 8.
- **Cut times are frame middles.** The picker sends `(frame + 0.5) / fps` and reads a stored cut back as `floor(cut * fps)`. A seek to a frame's exact start can land a microsecond early in the browser and show the previous frame; the middle shows the right one, and the worker's "at or before" rule takes the same frame. The last selectable frame is the last whose middle lies before the end (191 for 8 s at 24 fps).
- **Stale variants** are found from the output key shape (`outfit/<p>/<job>/<upload>/output.<ext>` names its job): a video built from an image other than the accepted one, an image of outfit k>0 from a frame other than outfit k-1's current one, a join from other videos or cuts. They are marked and their accept button is disabled, with the reason, because the server answers 409 (kept on purpose). A 409 from accept still shows the server's words plus that explanation.
- **Locked card.** A card is locked, image, video and cut alike, until outfit k-1 has a done cut frame.
- **Image accept resets later outfits** (2026-12-03, the user's answer to the open question here). Accepting a different image on outfit k now clears k's video, cut and frame and everything on the outfits after k, as a video accept does. The confirm dialog lists each later outfit's losses (and open jobs it cancels) before anything is sent; `fake-outfit-server.ts` applies the same rule.
- **Resets** are previewed client-side from the same rules and confirmed in a dialog that lists each outfit's losses (and the accepted join); cancelling sends nothing. After the action the page shows what the server says it reset.
- **A dead muse.ai session** (`upstream_auth_failed` / "import fresh cookies" in the job error) adds the `scripts/muse2api-import-cookies.mjs --replace` hint under the provider's error.
- **Polling** asks for the project every 3 s only while a job is open, and at once after every action (buttons stay disabled until that answer arrives). Signed links are fetched only for files without a fresh one and renewed 60 s before they expire. Downloads use `?download=1` (attachment), which works across origins.
- **Dependencies.** The tab imports `errorText` from `src/products/format.ts`, which is still uncommitted with the products tab; commit them together.

## Results

- `pnpm --filter web test`: 23 files, 247 tests pass (18 in `src/outfit`).
- `tsc --noEmit`, `eslint`, `vite build`: clean. The built bundle has no `MUSE2API` key name or muse2api URL; only the provider id `muse2api` appears.

## Verification

- `pnpm --filter web test`
- `pnpm --filter web lint` and `pnpm --filter web build`

## Success Criteria

- Every step of the workflow can be done from the tab, without curl.
- No gateway key or muse2api URL appears in `services/web`.
