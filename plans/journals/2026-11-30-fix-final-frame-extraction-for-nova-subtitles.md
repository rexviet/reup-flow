---
title: Fix final-frame extraction for Nova subtitles
date: 2026-11-30
summary: "Recover the actual final video frame when audio outlasts video, deploy the worker and resume two failed Nova runs."
---

# Fix final-frame extraction for Nova subtitles

## Repair

source_frame now handles ffmpeg succeeding without writing a JPEG at a sample within the final 250 ms of the container. It decodes the short tail and retains the actual final frame; samples outside the video still fail explicitly. Both normal and cropped subtitle-band extraction use the same behavior. Temporary output is removed on success and failure.

## Verification and rollout

31 focused tests passed, including real ffmpeg media where audio outlasts video and an out-of-range rejection. Ruff and diff checks passed. Verified the formerly failing timestamps on both captured Nova sources: 384750 ms for 7680894467406276837 and 888250 ms for 7683857346146331385 now yield valid JPEGs. The rebuilt worker-agents source hash matches the tested source. Existing unrelated dirty localization files matched the running worker before deployment and were preserved.

A fresh database backup was saved to backups/pre-resume-nova-261130-213612.dump. The dashboard resume API accepted both videos without skips, retaining generation 1 and completed steps. Full pipeline completion is still pending. Investigation of slow processing found pending IO activities waiting for available slots; concurrency was not changed.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
