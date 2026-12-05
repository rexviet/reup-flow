---
title: Plan the dance outfit-change video tool
date: 2026-12-02
summary: "Seven-phase plan for a dashboard tab that chains image edits and image-to-video through a pluggable provider, muse2api first."
---

# Plan the dance outfit-change video tool

## What happened
Planned a new `#/outfit` dashboard tab that builds an outfit-change dance video: image edit, image-to-video from that frame, a cut point picked by the user, the frame at the cut starts the next outfit, then a concat. Plan: `plans/261202-1414-dance-outfit-change-tool/`.

## Decisions
- Architecture A: the NestJS downloader owns tables, dashboard API, storage and signed media links; a new host Python `outfit-worker` (pm2) claims jobs over internal HTTP, like `reup-product-match-worker`.
- `ImageProvider` / `VideoProvider` protocols with a registry; muse2api is the first provider, Veo later.
- Step functions are pure (inputs in, file out) so the claim loop can later be replaced by a Temporal workflow with signals for accept, regenerate and cut.
- Review gate after every image and video; every generation is a job row and variants are kept.
- A live muse2api spike (phase 4) gates the worker loop and the UI, because muse2api's README says it was never run against a real muse.ai account.

## Findings that shaped the plan
- The downloader image has no ffmpeg; only the localization image does. ffmpeg work goes to the worker.
- Signed media tokens are keyed by `awemeId.generation.kind`; outfit assets need new kinds (the `product_cover` kind is the precedent).
- The downloader has no multipart upload yet; multer comes with `@nestjs/platform-express`.
- The user's SWAP prompt keeps "face ... match the second image" (the outfit image); kept verbatim as they chose, editable per project.

## Next steps
Run `/ak:cook plans/261202-1414-dance-outfit-change-tool/plan.md`. Phases 1 and 3 can start in parallel.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
