---
title: Live test of the outfit dance prompt
date: 2026-12-03
summary: "Generated and visually reviewed three clips; selected brown, kept red as alternate, rejected blue for first-frame drift."
---

# Live test of the outfit dance prompt

## Work

Ran the exact revised plan prompt through the existing outfit provider spike, matching Gen Video's muse2api path, against three existing studio input images. Four explicit submissions produced three clips; one terminal no_account_available failure was confirmed by GET before the fresh blue test. Every individual task was submitted once.

## Evidence and decision

All clips decode, are 720x1280 at 24 fps, and last about 8 seconds. Inspected 64 timestamped frames per clip, actual frame-0 comparisons and enlarged face/hand samples for brown. Selected brown for its light outfit-showcase groove and finish; red is an alternate. Blue was rejected because its first frame visibly rescales/reposes the subject. Even brown regenerates input details, so exact-first-frame continuity is not guaranteed.

Outputs, exact prompt, task logs and report are in data/review/dance-prompt-261203/. Updated the plan and phase-02 follow-up with live evidence. Runtime defaults and saved canvas nodes remain unchanged. No audio listening test, background test or skirt-input test was performed.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
