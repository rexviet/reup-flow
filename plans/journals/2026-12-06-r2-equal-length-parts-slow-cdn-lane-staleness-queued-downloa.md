---
title: "R2 equal-length parts, slow-CDN lane staleness, queued download stage"
date: 2026-12-06
summary: Fixed R2 InvalidPart by sending exact partSize parts; diagnosed never-ticking lanes as trickling CDN transfers; split pending into download_queued
---

# R2 equal-length parts, slow-CDN lane staleness, queued download stage

## What happened

Lite stack (storage = Cloudflare R2) logged `InvalidPart: All non-trailing parts must have the same length.` several times a minute; download-4/download-6 reported "has not ticked ... (last tick: never)"; dashboard showed "Đang tải 1205" while ~1202 were only queued.

## Root causes

1. `S3Storage.put` flushed everything pending once `pendingBytes >= partSize`, so non-trailing parts were >= partSize and uneven. MinIO/S3 accept that; R2 rejects it at CompleteMultipartUpload. Every video was downloaded in full and then thrown away.
2. Lanes 4/6 were not dead. With the lite container read-only (`ss -tin` from a sidecar sharing its netns), their CDN sockets had last sent a request ~14 min earlier (at lane start) and were still receiving at roughly 1-4 KB/s. undici `bodyTimeout` (30s) is inactivity-based, so a trickle never trips it; the heartbeat renews the lease on progress. download-2 later showed the same pattern: a 5m24s tick that ended in `BodyTimeoutError`. The watchdog line is literally true, so no code change. Plausibly aggravated by #1 (every lane re-downloading full videos repeatedly), but that is not proven.
3. `computeStage` mapped video status `pending` and `downloading` both to stage `downloading`.

## Changes

- `services/downloader/src/storage/s3.storage.ts`: slice the stream into parts of exactly partSize, carrying the remainder forward; last part may be shorter; empty body still sends one empty part.
- New `test/storage/s3.part-sizes.spec.ts`: an in-memory double that enforces R2's rule at Complete (equal non-trailing parts, trailing part no larger), with real byte round-trips. It was red before the fix and goes red again when the slicing is broken.
- New stage `download_queued` ("Chờ tải") for `pending`, in the downloader STAGES, the web types, labels and tones, and docs/admin-dashboard.md. Stage and service tests cover the counts and the filter; breaking the mapping turns them red.

## Decision

No change for #2: adding a minimum-throughput or total-transfer guard is a product/ops threshold, so the controller decides it.

## Next steps

- Rebuild lite and watch for the InvalidPart lines to stop.
- Decide whether to abort CDN transfers below a minimum throughput (e.g. < X KB/s over N min) so one trickling video cannot hold a lane for hours.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
