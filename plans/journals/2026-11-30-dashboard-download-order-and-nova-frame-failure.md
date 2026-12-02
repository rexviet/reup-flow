---
title: Dashboard download order and Nova frame failure
date: 2026-11-30
summary: Sort pipeline by completed download time; diagnose two Nova failures at final-frame extraction.
---

# Dashboard download order and Nova frame failure

## Changes and validation

Dashboard lists completed downloads by localization_outbox.enqueued_at descending, followed by videos without that marker. Source publish dates still own date filters. Existing timestamps are preserved when localization is rerun. Repository and service checks passed: 37 tests; Docker build compiled successfully and the nest service was rebuilt.

## Nova diagnosis

Both g1 runs failed complete_transcript after five attempts because ffmpeg produced no JPEG at the final sample. Reproduced on captured sources: 384.750 s and 888.250 s return exit 0 without a frame; sampling 250 ms earlier succeeds. The video streams end before the audio/container durations. No localization code or failed-run state was changed during this investigation.

## Existing work

Preserved unrelated dirty files, including the dashboard's existing bulk-download documentation. Database backup: backups/pre-download-order-261130-2131.dump.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
