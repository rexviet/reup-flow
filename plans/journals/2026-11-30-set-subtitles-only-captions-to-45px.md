---
title: Set subtitles-only captions to 45px
date: 2026-11-30
summary: Updated 19 awaiting-review subtitles-only revisions and deployed the 45px default; dubbed captions retain their existing size.
---

# Set subtitles-only captions to 45px

## Outcome

Subtitles-only captions now use a fixed 45px font with proportional line height and outline. Layout, first review generation and subsequent companion saves share the mode-specific selection. Full dubbing preserves its original height-based caption size. Updated docs/review-companion.md.

## Verification

118 tests passed inside an isolated runtime container with RAQM, covering caption layout, project generation, revision preparation and companion saves. Local Pillow lacks RAQM, so its layout suite could not provide valid runtime evidence. Corrected a stale save-protection test that assumed 20px on a 360px-high fixture; it still requires an actual edit, a conflict and preservation of source. Ruff and diff checks passed.

## Rollout

Rebuilt worker-agents, worker-media and review-bridge. Backed up all 19 selected HEADs, manifests and HTML to backups/subtitles-font-45-261130-220940.json before mutation. Each new revision was committed through Repository.prepare/activate with HEAD CAS, keeping cue text, timing, audio and SRT unchanged. Verified all 19 durable HEADs after writing. Detailed receipts and verification are in output/subtitle-previews/font-45-apply-results.jsonl and font-45-verification.json. No video was approved, rendered or published by this operation.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
