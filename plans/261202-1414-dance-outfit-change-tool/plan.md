---
title: "Dance outfit-change video tool"
description: "A dashboard tab that chains image edits and image-to-video generations through a pluggable provider (muse2api first) into one outfit-change dance video."
status: in-progress
priority: P2
effort: "5.5d"
branch: short
tags: [feature, frontend, backend, database, api]
blockedBy: []
blocks: []
created: 2026-12-02
---

# Dance outfit-change video tool

## Overview

A new dashboard tab, `#/outfit`, builds an outfit-change dance video step by step. The user uploads one character image, N outfit images and, optionally, one background image. For each outfit the tool generates a still in the new outfit, turns it into a dance video, and lets the user pick a cut point. The frame at that cut point starts the next outfit, so the pose carries over. At the end the trimmed clips are joined with a hard cut or a white flash.

Image and video generation sit behind `ImageProvider` and `VideoProvider` interfaces so the provider is a configuration choice. The first provider is muse2api (OpenAI-compatible gateway to muse.ai). A Veo provider comes later.

This feature is independent of the reup pipeline. It only shares the dashboard, the NestJS API, Postgres, storage and the host-worker pattern.

## Accepted decisions

- **Architecture A.** `services/downloader` (NestJS) owns tables, the dashboard API, media storage and signed media links. A new host Python worker in `services/localization` claims jobs over internal HTTP endpoints, the same way `reup-product-match-worker` does. It holds the provider code and runs ffmpeg.
- **Temporal later.** Each step is a pure function: input storage keys and parameters go in, an output file comes out. The claim loop is a thin driver around those functions. A later move to a Temporal workflow wraps them as activities, and the approve, regenerate and cut actions become signals.
- **Human review at every step.** After each image and each video the user accepts or regenerates. Every generation is a new job row, and older variants stay visible.
- **muse2api runs inside the stack.** It is the submodule `src/muse2api` (the user's fork `rexviet/muse2api`), built as a `docker compose` service like `src/Douyin_TikTok_Download_API`. Its data volume holds the muse.ai cookies in plain text, so it is a named volume outside the working tree. The user only imports cookies, with a script.
- **Gateway key stays server side.** The muse2api key lives only in the worker's environment, never in the web bundle (`VITE_API_KEY` is baked into the bundle).
- **Optional background image.** With a background, the first image job uses three references (character, outfit 1, background). The later outfits keep the background because each one edits the previous video's cut frame. Without one, the tool keeps the plain light-gray studio.
- **Two prompt sets.** The user's verbatim prompts are the defaults for a project without a background. A project with a background is seeded with a second set whose only change is the background wording, so the hard-coded "light-gray studio" does not pull the scene back to grey. Both are listed below.
- **Prompts are project defaults** that can be edited on the UI. The project stores its own copy, chosen at creation from the right set.

## Workflow

```mermaid
flowchart TD
    U[Upload character + outfits 1..N + optional background] --> I1[Image job: character + outfit 1 + background if any, prompt START or START_BG]
    I1 -->|accept| V1[Video job: start frame = accepted image, prompt DANCE]
    I1 -->|regenerate| I1
    V1 -->|accept| C1[User picks cut time k]
    V1 -->|regenerate| V1
    C1 --> F1[Frame job: extract frame at cut]
    F1 --> Ik[Image job: cut frame + outfit k+1, prompt SWAP]
    Ik --> Vk[Video job ...]
    Vk -->|last outfit accepted| J[Concat job: clips trimmed at cuts, last full, cut or flash]
    J --> D[Download mp4]
```

## Default prompts

**START (image, outfit 1).** Inputs in order: character image, outfit 1 image.

> Combine the two images: the woman from the first image [Image #1] wearing the outfit from the second image [Image #2], standing in a relaxed neutral pose facing the camera, full body visible from head to feet, vertical 9:16, plain seamless light-gray studio backdrop with a soft vignette and soft floor shadow, soft even lighting. Keep her face, identity and hairstyle exactly as in the first image. Photorealistic.

**SWAP (image, outfit k > 1).** Inputs in order: cut frame of the previous outfit's video, outfit k image. Verbatim from the user.

> Edit the first image: [Image #1] change only her outfit to match the second image [Image #2]. Keep everything else exactly the same: her face and identity (match the second image), hairstyle, body pose, hand positions, body size and position in the frame, camera angle, lighting, and the plain light-gray studio background. Photorealistic, natural fabric folds that follow her current pose. Keep the exact same background color, vignette, floor shadow, and the exact same body size and position in the frame as the first image.

**DANCE (video).** Input: the accepted image as the first frame. Verbatim from the user.

```text
A young woman performs a lively, free-spirited K-pop style dance in a photo studio, full body visible from head to feet at all times. She dances with real energy and joy, using her whole body: hips, shoulders, arms, legs and hair all moving together, natural and confident like a trained dancer having fun.

Choreography:

0-2s: she bounces into the beat, steps to the left and right with bent knees, shoulders popping, arms swinging wide.
2-4s: she turns her whole body to show her back to the camera with a sassy step, looks back over her shoulder with a smile, then turns her whole body back around to face the camera, hips and feet turning together with her shoulders.
4-6s: she steps forward and back in a quick groove, rolls her body in a smooth wave from chest to hips, arms flowing up over her head.
6-8s: a quick half turn to the side and back, a playful hair flip, and she finishes facing the camera with both hands clasped at her chest, smiling, holding still.

Camera: locked-off static shot, eye level, vertical 9:16, no zoom, no pan, no camera movement. Her whole body stays inside the frame during every move, including the spins.

Setting: plain seamless light-gray studio backdrop with a soft vignette and a soft floor shadow, soft even lighting, no props.

Style: photorealistic, consistent face, hair and outfit throughout, natural momentum and weight shifts, fabric and hair react to every move, correct hands and fingers, no motion glitches.

Audio: quiet studio room tone only, no music, no speech.
```

### Prompt set for a project with a background image

When the user uploads a background, the project is seeded with this set instead. Only the background wording differs from the set above, so the choreography and the user's other wording stay the same.

**START_BG (image, outfit 1).** Inputs in order: character image, outfit 1 image, background image.

> Combine the three images: the woman from the first image [Image #1] wearing the outfit from the second image [Image #2], standing in a relaxed neutral pose facing the camera in the place shown in the third image [Image #3], full body visible from head to feet, vertical 9:16. Use the third image as the background exactly: same place, perspective, colours and lighting, with a natural contact shadow under her feet and lighting on her that matches the scene. Keep her face, identity and hairstyle exactly as in the first image. Photorealistic.

**SWAP_BG.** The user's SWAP with only the background wording changed: "and the plain light-gray studio background" becomes "and the background", and "Keep the exact same background color, vignette, floor shadow" becomes "Keep the exact same background, floor shadow".

> Edit the first image: [Image #1] change only her outfit to match the second image [Image #2]. Keep everything else exactly the same: her face and identity (match the second image), hairstyle, body pose, hand positions, body size and position in the frame, camera angle, lighting, and the background. Photorealistic, natural fabric folds that follow her current pose. Keep the exact same background, floor shadow, and the exact same body size and position in the frame as the first image.

**DANCE_BG.** The user's DANCE with two lines changed: "in a photo studio" becomes "in the place shown in the starting frame", and the `Setting:` line becomes:

```text
Setting: exactly the background shown in the starting frame, unchanged for the whole video, no new props or people, lighting consistent with the scene.
```

The `Audio:` line keeps "quiet studio room tone only", which still fits; the user can edit it per project.

## Phases

| # | Phase | Status |
|---|-------|--------|
| 1 | [Data model and migration](./phase-01-data-model-and-migration.md) | Done |
| 2 | [Dashboard and worker API](./phase-02-dashboard-and-worker-api.md) | Done |
| 3 | [Providers and step functions](./phase-03-providers-and-step-functions.md) | Done |
| 4 | [muse2api in the repo](./phase-04-muse2api-in-repo.md) | Done |
| 5 | [muse2api live spike](./phase-05-muse2api-live-spike.md) | Done ([report](./reports/spike-muse2api.md); fork fix `65b9b4c` to push) |
| 6 | [Worker loop and host process](./phase-06-worker-loop-and-host-process.md) | Done |
| 7 | [Outfit dashboard tab](./phase-07-outfit-dashboard-tab.md) | Done |
| 8 | [Real end-to-end run and docs](./phase-08-real-end-to-end-run-and-docs.md) | Done with concerns (background project, crash check and mutation checks not run) |

Phases 1, 3 and 4 are independent and can run in parallel. Phase 2 needs phase 1. Phase 5 needs phases 3 and 4, and gates phases 6 and 7. Phase 8 needs everything.

## Non-goals

- No link to the reup pipeline (outbox, localization workflows, publishing).
- No Veo provider implementation. Only the interface and registry slot.
- No Temporal workflow now. Phase 3 keeps the step functions ready for it.
- No multiple users, no billing, no quota tracking.
- No changes to muse2api inside reup-flow's tree. It lives as the submodule `src/muse2api` (fork `rexviet/muse2api`); any fix goes to the fork.

## Success Criteria

- [x] A project with 2+ outfits runs end to end on the `#/outfit` tab through real muse2api, with accept and regenerate at every step, cut points picked on the UI, and a downloadable joined mp4 in both transition modes. (2026-12-03, phase 8; regenerate exercised on the first image only)
- [x] Switching provider is a configuration change (`OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER`, or the project's own choice), with no change to the workflow code.
- [x] The muse2api key never reaches the web bundle or the downloader.
- [x] Tests: migration spec, API e2e specs, provider tests against an HTTP double that fails the way muse2api does (401, task `failed`, poll timeout, missing `result.url`), ffmpeg step tests on real tiny media, and web tests for the tab.
- [ ] A worker restart or crash in the middle of a job does not lose the job: the lease runs out and the job is claimed again, up to the attempt limit. (Covered by worker tests against the downloader double; the live crash check was not run.)

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| muse2api has never run against a real muse.ai account (its README says so) | The only provider may not work | Phase 5 spikes it with the user's account before the worker loop and UI are built. Fixes go to the fork after the user agrees. |
| muse.ai video length or size differs from 8 s 720x1280 | Cuts and concat assume one format | Store each video's real duration, size and fps from ffprobe. The concat normalises fps, size and pixel format. |
| Generations take many minutes | HTTP timeouts, lost work | Jobs are async with a lease. Provider calls poll with an overall timeout below the lease. |
| Identity drift across outfits (each video starts from an edited frame) | Face changes over the chain | Out of scope to solve. The review gate lets the user regenerate. |
| Cookie-based muse accounts get rate limited or banned | Jobs fail | Errors carry the provider message to the UI. Provider is swappable. |

## Unresolved questions

- ~~What video duration and size muse.ai actually returns for image-to-video.~~ Phase 5: 8.000 s, 720x1280, 24 fps, AAC mono 24 kHz.
- Phase 8: muse.ai does not always return 8 s 720x1280 (also 8 s 704x1248 and 10 s 720x1280), and a video's first frame can differ from its image, which breaks pose continuity at a join.
- Image edits come back at 498x885 WEBP (probably muse.ai's chat preview). Is a full-size image available? (fork question, not blocking)
