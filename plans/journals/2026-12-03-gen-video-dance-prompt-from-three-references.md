---
title: Gen Video dance prompt from three references
date: 2026-12-03
summary: Revised the outfit-node-canvas plan choreography using three local dance videos; runtime unchanged.
---

# Gen Video dance prompt from three references

## What happened

Inspected `/Users/vietphung/Downloads/dance_ref_1.mp4`, `dance_ref_2.mp4` and `dance_ref_3.mp4` through chronological frames every 0.5 seconds and ending frames every 0.25 seconds. The common movement is a relaxed outfit-showcase groove with compact hand gestures, small steps, shoulder/hip sways and occasional outfit-showing turns.

## Decision

Updated `plans/261203-1444-outfit-node-canvas/plan.md` with timestamped visual observations, a complete eight-second DANCE prompt and exact DANCE_BG setting substitution. Preserved the existing first-frame prefix verbatim, static camera, identity/outfit continuity and quiet audio. Added a phase-02 follow-up note distinguishing this revision from the already completed implementation. Runtime code and saved node prompts remain unchanged.

## Verification and next steps

Checked prefix equality with runtime, source-file existence, local phase links and balanced code fences. No paid generation was run. Generated-motion verification and applying the defaults to runtime remain pending future implementation.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
