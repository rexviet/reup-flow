---
title: "Outfit tool phase 8: the real end-to-end run"
date: 2026-12-03
summary: "Migration applied on the lite database, nest/web rebuilt, the outfit worker under pm2, and one 2-outfit project driven through the #/outfit tab in Chrome: 5 paid calls, each once, joins in both modes. It works, but muse.ai's video does not always start from its image, so the pose jumps at the join."
---

# Outfit tool phase 8: the real end-to-end run

## What happened
- `scripts/lite.sh migrate` applied `261202-outfit-projects.sql` on the lite (Supabase) database. The script backed up to `backups/migrations-20261203-081143-81281.dump` and restore-tested it first. I checked the file and its sha256 afterwards rather than before: the script's own `set -e` order (dump, sha, restore, then apply) was the guard.
- Rebuilt `nest` (232 s) and `web`, then started `reup-outfit-worker` under pm2 with the lite compose variables. Deploy order: `nest`, then the worker.
- The first attempt at the UI run stopped: the Chrome extension was not connected. The user reopened Chrome and the run went through the tab.
- Project `883b867c…`: START image, one regenerate, accept the second; video 1 (68 s); cut at frame 108 with the frame step button; SWAP (55 s); video 2 (60 s); join with a hard cut (14.5 s) and with a flash (14.25 s); flash chosen as final. Every job `attempts == 1`. Videos copied to `data/review/outfit-e2e-261203/` as each finished.
- Docs: a Vietnamese section "Đổi trang phục" in `docs/admin-dashboard.md` (the tab, muse2api and cookies, `.env` keys, the worker, adding a provider, what the run showed); `README.md` lists `muse2api` and `reup-outfit-worker`.

## Findings
- **The pose does not carry over at the join.** The SWAP image kept the cut frame's arms-out pose, but the outfit 2 video started from a neutral arms-down pose. The video job's input key was the accepted image, so this is muse.ai's image-to-video using the image as a reference, not an exact first frame. The tool's chain is right; the provider does not honour "first frame". The review gate (regenerate the video) is the only lever today.
- **Sizes and lengths vary.** Same request, two answers: 8 s 704x1248 and 10 s 720x1280. Storing ffprobe's numbers and normalising in the concat (phase 1 and 3 decisions) paid off; the plan's "8 s 720x1280" assumption would have broken the join otherwise. The project header still shows the requested size.
- The ✦ watermark of `outfit-03.png` was not copied this time (it was in the spike).
- Flash: the outgoing clip cuts to full white, then fades into the next clip.

## Decisions
- Background project skipped (the user's choice, no background image).
- Crash check not run: it needs another paid video and was not in the run the user scoped.
- Mutation checks and further suites not run: the machine was overloaded, the user's choice. Suites run before that: worker 138, web 248, downloader outfit-related 122, all green; the full downloader run had 10 failing suites unrelated to the outfit code.
- Fixed a stale docstring in `outfit/registry.py` (it named `OUTFIT_IMAGE_PROVIDER`; the variable is `OUTFIT_DEFAULT_IMAGE_PROVIDER`). Comment only.

## Review
Read-only review of the docs, README and docstring against the source: env names (`env.ts`, `worker.py`), the import script's flags, the registry and provider protocol names, nginx's 450 MB, the reset rules, and the measured numbers. Found and fixed the docstring above and the same wrong names in the plan's success criteria; the watermark line was corrected after checking the frames.

## Next steps
- Decide whether to spend credit on the crash check and the background project.
- Consider a "check the first frame" hint on the video card, or a provider that honours a first frame (Veo), since pose continuity is the point of the tool.
- Run the deferred mutation checks when the machine is free.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
