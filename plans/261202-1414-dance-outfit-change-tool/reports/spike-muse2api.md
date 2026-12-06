# Spike: muse2api against the real muse.ai account

Date: 2026-12-02. Gateway: `reup-lite-muse2api-1` (lite stack, `127.0.0.1:18610`). Account `acc_61a001cfd5` (label `main`). Tool: `services/localization/scripts/outfit_spike.py`. Outputs: `output/outfit-spike-261202/` (not committed), copies for review in `data/review/outfit-spike-261202/`.

## Result: it works

After one fix in the fork (below), one START image edit, one DANCE image-to-video and one SWAP edit all went through the phase 3 provider and step functions without changes. Each paid call ran once.

| Call | Inputs | Time | Result |
|---|---|---|---|
| START image edit | `red-outfit-face-v2/front.png`, `outfit-transfer/outfit-02.png` | 39.9 s (one synchronous request) | WEBP 498x885, 14.8 KB |
| DANCE image-to-video | the START image as first frame, 8 s, `720x1280` | 60.7 s submit to downloaded file | MP4 below |
| frame | the video at 3.0 s | local | PNG 720x1280, frame at 3.000 s |
| SWAP image edit | the 3.0 s frame, `outfit-transfer/outfit-03.png` | 46.9 s | WEBP 498x885, 16.7 KB |

### The video, measured with ffprobe

- Container MP4, 8.000 s, 2,961,205 bytes (about 2.96 Mbit/s).
- Video: H.264 High, 720x1280, yuv420p, 24 fps constant (`24/1`), 192 frames.
- Audio: AAC LC, **mono, 24 kHz**, about 88 kbit/s, 8.000 s.
- The video matches the first frame (her face, outfit and the gray studio are kept), follows the choreography roughly (bounce, turn to the back and around, arms up, hands clasped at the end) and keeps her whole body in frame.

### Task statuses seen while polling

`queued` (submit answer at 0.1 s) → `running` (from the first poll at 5.1 s) → `succeeded` with `progress` 100 at 60.5 s. 12 polls, 5 s apart. Then `GET /v1/media/vid_<id>.mp4` with the key returned the file. These names match muse2api's source and the provider's `RUNNING` and `SUCCEEDED` sets. `failed` and `cancelled` were not seen.

### SWAP order check

The two references arrive in order. The output keeps the pose of image 1 (the cut frame: arms out, facing the camera) and takes the outfit of image 2 (gray corset vest, light-blue shirt, lanyard, gray trousers, black shoes). The face stays recognisable.

## The fix that was needed

The first START call failed after 0.7 s, before reaching muse.ai: HTTP 502 `upstream_error`, "browser error: Sanitizing cookie failed". muse2api's browser driver set every account cookie with `domain: ".muse.ai"`. The account holds `__Host-hatch_one_tap`, and Chromium refuses a `__Host-` cookie that has a domain. This was proven in the container's own Chromium with a dummy cookie, using `__Host-` and `__host-` with a domain versus with `url: "https://muse.ai/"`. The failed call put the account in a 2-minute cooldown. No credit was spent.

The fix is on fork branch `fix/host-prefixed-cookies`, commit `65b9b4c`, not pushed. `_set_cookies` gives a cookie whose name starts with `__host-` (any case, as Chromium matches it) `url = f"{muse.SITE}/"` and no domain. Other cookies keep `.muse.ai`. The new test `tests/test_browser_cookies.py` uses a CDP double that refuses what Chromium refuses. Three of its four tests fail before the fix. The fork's suite passes (193) and ruff check is clean. The container was rebuilt from the local submodule, and the account and its cookies survived in the named volume.

Follow-up, approved by the user: commit `db31ddc` on the same branch (not pushed) skips a non-session cookie that Chromium refuses, with a warning that names the cookie and never its value. A refused session cookie (`muse.SESSION_COOKIES`) or a closed CDP connection still fails the account. Fork suite 199 passed, ruff clean, container rebuilt and healthy, `acc_61a001cfd5` still active.

## Findings for the next phases

1. **Defaults are right.** `video_seconds` 8 and `video_size` `720x1280` (phase 1) are exactly what muse.ai returns. No change.
2. **Statuses and timeouts.** The provider's status sets and its 5 s poll are right. A video took about 1 minute, well inside the 20-minute deadline. muse2api can, at worst, keep waiting 2.5 x its 600 s video timeout (1500 s), which is beyond the provider's 1200 s. Raising the provider default would leave too little of the 30-minute lease for the download and upload, so it stays 1200 s. A deadline that runs out is Transient and is retried, which pays for another video. This is rare enough to leave.
3. **Image edits come back small: 498x885 WEBP, about 15 KB.** The video is 720x1280 from the same account. The image is probably the chat's preview rendition of the attachment (`currentSrc` of the `<img>`), not the full-size file. It is good enough as a first frame, since the video came out sharp at 720x1280. But the accepted stills the user reviews are low resolution. Worth checking in the fork whether muse.ai offers a full-size download link for images. Not a blocker for phases 6 and 7.
4. **Source audio is mono 24 kHz room tone.** `run_concat` already maps only its own silent stereo 48 kHz track (`-map <n>:a` on `anullsrc`), so the clips' audio is dropped. No change.
5. **Watermark carried over.** `outfit-03.png` has a small ✦ sparkle mark in the bottom-right corner, and the SWAP output copied it. Outfit references should be clean, or the SWAP prompt can say to ignore marks in the second image. This is a user prompt/content choice.
6. **Pose and size drift in SWAP.** The pose is kept, but she is slightly smaller in frame than in the cut frame. The review gate (regenerate) covers this. The plan already lists identity drift as out of scope.
7. muse2api answers a browser failure like the cookie one as HTTP 502 `upstream_error`, which the provider treats as Transient. A worker retries it at no cost. No change.
8. The imported account has no cookie expiries stored, so muse2api sets each cookie for 7 days on every request. Harmless.

## Re-run

```bash
cd services/localization
export COMPOSE_FILE=docker-compose.lite.yml COMPOSE_ENV_FILES=.env,.env.lite
O=../../output/outfit-spike-261202
uv run python scripts/outfit_spike.py image --prompt-file $O/prompts/start.txt --out $O/start \
  ../../output/imagegen/red-outfit-face-v2/front.png ../../output/imagegen/outfit-transfer/outfit-02.png
uv run python scripts/outfit_spike.py video --prompt-file $O/prompts/dance.txt --out $O/dance \
  --video-timeout 1700 $O/start/image.webp
uv run python scripts/outfit_spike.py frame --at 3 --out $O/cut-3s.png $O/dance/video.mp4
uv run python scripts/outfit_spike.py image --prompt-file $O/prompts/swap.txt --out $O/swap \
  $O/cut-3s.png ../../output/imagegen/outfit-transfer/outfit-03.png
```

The prompt files in `output/outfit-spike-261202/prompts/` are START, DANCE and SWAP copied verbatim from `plan.md`. Each `image`/`video` run writes `<kind>-log.json` with every gateway answer (path, HTTP status, task status, progress). The logs never include headers or bodies. The log of the failed first call is kept in `output/outfit-spike-261202/start-failed-cookie/`.
