---
title: "Outfit tool phase 7: the #/outfit dashboard tab"
date: 2026-12-03
summary: "The #/outfit tab: project list and multipart create, one card per outfit with image and video variants, a frame-accurate cut picker, reset confirmations, prompt editor and join; tests run against a stateful fake of the server's rules. Review found a locked card that still allowed video generation and a cut preview that could show the frame before the worker's."
---

# Outfit tool phase 7: the #/outfit dashboard tab

## What happened
Implemented phase 7 of `plans/261202-1414-dance-outfit-change-tool/` in `services/web` (work started 2026-12-02, interrupted by the machine sleeping, finished 2026-12-03):
- `src/outfit/`: `OutfitPage.tsx` (list, delete, new-project form with a reorderable outfit list), `OutfitProject.tsx` (page, reset confirmations, join panel), `OutfitItemCard.tsx`, `CutPicker.tsx`, `PromptEditor.tsx`, `useOutfitProject.ts` (project polling and signed-link cache), `workflow.ts` (the rules the page derives: locks, readiness, stale variants, reset previews).
- `src/api/client.ts` and `types.ts`: one function per phase 2 route; `request()` no longer sets a JSON content type on a `FormData` body.
- Route `#/outfit` and `#/outfit/<uuid>` in `App.tsx`, nav entry in `AppShell.tsx`; `VideoPlayer` takes a `className` (portrait videos); `ConfirmDialog` keeps line breaks; `withDownload` moved to `dashboard/format.ts` and shared.
- `nginx.conf`: an exact location for the create call with `client_max_body_size 450m`. Without it the built image would have refused every project with more than 1 MB of images.
- Tests: `fake-outfit-server.ts` is an in-memory version of the outfit routes behind a fake `fetch`, applying the server's rules (409s, frame gate, accept from current inputs only, resets, join preconditions). The tests click through the real components and the real client against it. 18 outfit tests.

## Decisions
- **Stale variants from key shape.** The API does not return output keys, but a job's `input.inputs` holds its source's output key, and that key names the source job. That is enough to mark variants the server will refuse (409, kept by the user's decision) and to say why before anyone clicks.
- **Reset preview on the client**, mirroring the service's rules, so the confirmation lists each outfit's losses before anything is sent; the server's own `reset` answer is shown afterwards.
- **Poll only while a job is open**, plus at once after every action. Links are requested only for files without a fresh one.
- **Visual check without the live stack.** The running `nest` container is three days old and has no outfit module, and the lite database has no outfit tables. Instead of rebuilding or migrating the user's stack, a scratch Vite config (outside the repo) served the same fake API with ffmpeg-made images and videos on port 5174. Stopped afterwards; the browser tab was closed.

## Review (code-reviewer subagent) and fixes
- **Medium:** a locked card hid only its image section. After a different image was accepted on outfit k, outfit k+1 still offered "regenerate video" and a cut on a chain that the next cut on k wipes, wasting minutes of muse.ai time. Now image, video and cut are all locked. A test checks this and fails when the lock is removed from the video section.
- **Medium:** the picker sent and sought `frame / fps`, a frame's exact start. Browsers keep media time in microseconds, so 190/24 can land just before the frame and preview frame 189 while the worker extracts 190. It now uses the frame's middle, `(frame + 0.5) / fps`, read back with `floor`.
- **Medium:** `<a download>` is ignored across origins; the link now uses `?download=1` (attachment), as the video detail page does.
- **Low, fixed:** buttons re-enabled before the post-action reload arrived; pausing could jump a frame (`round` → `floor`); signed links published only after the last batch; the cut preview did not mention the cancelled frame job; the nginx comment was wrong about location precedence.
- **Low, left:** the tab imports `errorText` from the uncommitted products tab (`App.tsx` already depends on it); they must be committed together. The page shows only placeholders when media links answer 503 (no `DASHBOARD_MEDIA_SECRET`).

## Results
- `pnpm --filter web test`: 247/247 (23 files). `tsc --noEmit`, `eslint`, `vite build`: clean.
- The built bundle has no muse2api key name or URL; only the provider id appears.

## Open question for the user
Accepting a different image on outfit k clears only k's own video, cut and frame (phase 2 rule). Outfit k+1 keeps an image built from the old frame until k gets a new cut. The UI now locks it in the meantime. Should the server also reset the later outfits on an image accept, as it does on a video accept?

## Next steps
- Phase 8: rebuild `nest` and `web`, apply the outfit migration, run a real project end to end, and write the docs.
- Mutation check deferred to the end of the plan.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
