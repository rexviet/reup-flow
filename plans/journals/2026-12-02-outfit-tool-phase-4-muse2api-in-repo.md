---
title: "Outfit tool phase 4: muse2api in the repo"
date: 2026-12-02
summary: "muse2api added as the submodule src/muse2api and an opt-in compose service with its cookies in a named volume, plus a cookie import script; the first start crash-looped because Chromium had no usable sandbox under Docker's seccomp profile."
---

# Outfit tool phase 4: muse2api in the repo

## What happened
Implemented phase 4 of `plans/261202-1414-dance-outfit-change-tool/`:
- `git submodule add https://github.com/rexviet/muse2api.git src/muse2api` (at `efc06dd`). The earlier staged `src/Douyin_Spider` entry in `.gitmodules` was left as it was.
- `docker-compose.yml`: service `muse2api` (profile `outfit`, `127.0.0.1:18610`, named volume `muse2api_data` at `/app/data`, `shm_size: 1gb`, browser driver, keepalive on, healthcheck on `/readyz` `driver.ok`). `docker-compose.lite.yml` extends it, because the user runs the lite stack.
- `.env.example`: `MUSE2API_API_KEY`, `MUSE2API_ADMIN_KEY`.
- `scripts/muse2api-import-cookies.mjs` and `scripts/lib/muse2api-cookies.mjs`, test `scripts/tests/muse2api-import-cookies.test.mjs` (unit tests plus the script run against an HTTP double of muse2api's admin API).
- `services/downloader/test/compose-constraints.spec.ts`: muse2api in the env allowlist and the list of services that publish a port, and its own describe block.

## The sandbox crash
The first `docker compose up -d muse2api` went unhealthy and kept restarting: "Chromium did not expose a DevTools endpoint". Running Chromium by hand in the image showed the cause, "No usable sandbox!". The image runs Chromium as uid 1000, and Chromium's sandbox needs a user namespace, which Docker's default seccomp profile blocks. muse2api adds `--no-sandbox` only as root.

Options: run as root (no sandbox at all), `CAP_SYS_ADMIN` (close to root), patch the fork (needs the user's go-ahead), or `seccomp=unconfined`. I picked `seccomp=unconfined` with `no-new-privileges` and `cap_drop: [ALL]`. Then I checked `/proc` inside the container: the renderers run in a new user namespace with seccomp mode 2, without `--no-sandbox`. Chromium's own sandbox is what protects against a hostile page, so it is the better trade. A test pins the three settings together.

## Decisions
- **Opt-in profile, like the review bridge.** Naming the service still starts it. `docker compose config` leaves it out without `--profile outfit`, so the import script passes that flag and phase 6 must too (recorded in the phase notes).
- **Health means Chromium is up**, not that an account exists: `/readyz`'s `ready` stays false until cookies are imported.
- **The script prints cookie names only.** The plan said to print muse2api's masked cookies, but that mask shows 8 characters of each value. A test fails if even the masked form appears in the output.
- **Keys from the environment or `docker compose config`** (and so from `.env`), never from the command line. On an error the script shows muse2api's message with the key and every cookie value replaced by `***`, and never the raw body.
- **Two different values for one cookie name are refused** instead of picking one silently.

## Verification
- Built and started under the lite project with throwaway keys passed in the shell environment, not written to `.env`: healthy. `/v1/models` with the key lists `muse-chat`, `muse-image`, `muse-video`; without the key it returns 401; `/admin/*` with the API key returns 401 once an admin key is set. No `api_key` file was generated in the volume.
- The script ran against the real container with fake cookies: import, `--replace`, the API key refused as the admin key, and the fallback to compose config with the empty keys in `.env`. Then the fake account was deleted, the container removed, the test volume removed and the keys erased. Nothing reached muse.ai: the browser starts on `about:blank`, and keepalive waits 6 h before its first round.
- `node --test scripts/tests/muse2api-import-cookies.test.mjs`: 13 passed after the review fixes. Spot mutations (printing the masked cookies, a loose `includes('muse.ai')` domain check) each turned tests red.
- `pnpm exec jest test/compose-constraints.spec.ts`: 46 passed, 3 failed. The 3 are pre-existing env-allowlist drift in `localization-starter`, `worker-agents` and `worker-media`, which the per-service split now shows.

## Review
A code-reviewer subagent checked the change against muse2api's source. It found nothing wrong with the compose service, the profile, the seccomp settings, the healthcheck, the volume or the key handling.
- **High, fixed:** a Netscape `cookies.txt` export, or a pasted request, went down the header path. It has no `;`, so the whole file became one "cookie name" split at the first `=`. That name held other sites' session values (or a bearer token). It would have been stored in muse2api and printed under "names only". Fixed in three ways: cookies.txt is now parsed field by field with the domain filter; the header path refuses newlines and tabs; and every name must be a valid RFC 6265 cookie name. New tests feed a cookies.txt file and a raw request, and removing the guards turns them red.
- **Medium, fixed:** two values for one muse.ai cookie aborted the import with advice that could not help. Real browser jars hold a stale host-only cookie beside a fresh domain cookie. The cookie on path `/` now wins, then the latest expiry, and the name is reported.
- **Medium, fixed:** the env-allowlist test was one loop, and a pre-existing failure stopped it before it reached muse2api. It is now `it.each`, one test per service. That also shows drift that was already there in the localization services' allowlists. It is not this phase's and was not touched; it is listed in the phase notes.
- **Low, fixed:**
  - a misleading test name;
  - the "no other service gets the key" check now covers the lite file too;
  - masking skips values shorter than 8 characters, since masking those would hide ordinary words;
  - a 2xx answer that is not JSON gets a clear error instead of a parse error;
  - millisecond expiries become seconds.
- **For phase 6:** fail clearly if the `MUSE2API_API_KEY` read from compose is empty.

## Next steps
- The user sets both keys in `.env`, starts the service, and imports cookies with the script (phase 5).
- Phase 6: `docker compose --profile outfit config`; `MUSE2API_BASE_URL=http://127.0.0.1:<published 18610>`; refuse an empty key.
- Someone should bring the localization env allowlists in `compose-constraints.spec.ts` up to date (outside this plan).
- Optional fork change: pin the `python:3.12-slim` base image by digest.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
