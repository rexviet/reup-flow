---
phase: 4
title: "Phase 4: muse2api in the repo"
status: done
priority: P1
effort: "0.5d"
dependencies: []
---

# Phase 4: muse2api in the repo

## Goal

Bring muse2api into reup-flow as a submodule (the user's fork, `https://github.com/rexviet/muse2api`) and run it as a `docker compose` service, so the user does not run it by hand. Add a script to import the muse.ai cookies.

## Context

- Precedent: `src/Douyin_TikTok_Download_API` is a submodule of a `rexviet` fork, built as a compose service (`docker-compose.yml` around line 122). `src/Douyin_Spider` is a submodule used by a host worker. `.gitmodules` lists both.
- The fork is at commit `efc06dd`, the same commit reviewed while planning.
- muse2api ships a `Dockerfile` (`python:3.12-slim` plus Chromium, port 18610, user `muse` uid 1000, `MUSE2API_DATA_DIR=/app/data`) and its own compose file with `shm_size: "1gb"`.
- muse2api stores accounts, cookies included, in plain JSON under its data dir (`accounts/store.py`). If `MUSE2API_API_KEY` is unset it generates a key into `data/api_key` on first start.
- Patches to muse2api, if phase 5 needs any, go to the fork, then the submodule pointer moves. They never go into reup-flow's own tree.

## Files to Create / Modify

- Modify: `.gitmodules` (submodule `src/muse2api`, url `https://github.com/rexviet/muse2api.git`)
- Create: the `src/muse2api` gitlink (`git submodule add`)
- Modify: `docker-compose.yml` (service `muse2api`)
- Modify: `.env.example` (`MUSE2API_API_KEY`, `MUSE2API_ADMIN_KEY` if muse2api has a separate admin key; check its `config.py`)
- Modify: `.gitignore` if the volume is a bind mount under the repo
- Create: `scripts/muse2api-import-cookies.mjs` (or `.sh`, matching what `scripts/` already uses for similar tools)
- Modify: `services/downloader/test/compose-constraints.spec.ts` if it asserts properties of every service (check it, and add the new service's constraints in the same style)

## Compose service

- `build.context: ./src/muse2api`
- `environment`: `MUSE2API_DRIVER=browser`, `MUSE2API_API_KEY` from the dotenv, keepalive on (`MUSE2API_KEEPALIVE_ENABLED=true`; confirm the variable name in its `config.py`)
- `shm_size: "1gb"` (Chromium needs it)
- `ports`: published on `127.0.0.1` only, for the host worker
- `volumes`: a **named volume** for `/app/data`. The data holds live session cookies in plain text, so a named volume keeps it out of the working tree and out of anything that copies the repo. Confirm it is not picked up by the repo's backup scripts (`backups/`, `scripts/apply-migrations.sh` only dumps Postgres, but check the others).
- `restart: unless-stopped`, and a healthcheck on muse2api's health route (`api/routes/health.py`)
- Not started by default if the stack uses profiles for optional services; check how `docker-compose.yml` treats other optional services and follow it.

## Cookie import script

- Reads a cookie export from a file path given as an argument (the JSON format exported by common cookie extensions, or `name=value; ...`), keeps only the `.muse.ai` cookies, and posts them to muse2api's `POST /admin/accounts` with a label.
- Reads the admin key from the environment, never from the command line, and never prints cookie values. It prints the account id, the masked cookies muse2api returns, and any `missing_cookies`.
- `--replace <account-id>` uses `PATCH /admin/accounts/{id}` to refresh an expired session.
- Test the parsing (both formats, filtering to `.muse.ai`) with the project's script test style (`scripts/tests/`).

## Tasks & Steps

1. Switch the gh account to `rexviet` if the submodule add needs auth (the fork is public, so it should not), then `git submodule add https://github.com/rexviet/muse2api.git src/muse2api`.
2. Add the compose service and the env keys.
3. `docker compose build muse2api && docker compose up -d muse2api`, then check that the health route answers and `GET /v1/models` lists `muse-image` and `muse-video`, using the key.
4. Write the cookie import script and its test.
5. Update the compose constraints spec if needed.

## Verification

- `docker compose ps muse2api` shows it healthy.
- `curl` to `http://127.0.0.1:<port>/v1/models` with the key lists the three muse models.
- `node --test scripts/tests/<new test>` (or the matching runner) passes.
- `pnpm --filter downloader test -- test/compose-constraints.spec.ts` passes.

## Success Criteria

- `docker compose up -d muse2api` is the only step to run the gateway.
- The user imports cookies with one script call and never pastes them into a terminal command line or into the repo.

## Checklist

- [x] Submodule `src/muse2api` (fork `rexviet/muse2api`, `efc06dd`) added with `git submodule add`; `.gitmodules` entry
- [x] Compose service `muse2api` (profile `outfit`, loopback port 18610, named volume `muse2api_data`, `shm_size: 1gb`, keepalive on, healthcheck), also in `docker-compose.lite.yml`
- [x] `.env.example`: `MUSE2API_API_KEY`, `MUSE2API_ADMIN_KEY`
- [x] `scripts/muse2api-import-cookies.mjs` + `scripts/lib/muse2api-cookies.mjs`, test `scripts/tests/muse2api-import-cookies.test.mjs`
- [x] `compose-constraints.spec.ts`: muse2api in the allowlist and publishers, its own describe block
- [x] Built and started locally: healthy, `/v1/models` lists `muse-chat`, `muse-image`, `muse-video`; script checked against the real container with fake cookies; stopped, test volume removed
- [x] Code review, findings fixed (see notes)
- [ ] Mutation check (deferred to the end of the plan)

## Implementation notes

For phases 5, 6 and 8.

- **Start it:** `docker compose up -d muse2api` (full stack) or `scripts/lite.sh compose up -d muse2api` (lite stack, which the user runs). Naming the service activates its `outfit` profile; an untargeted `up` and `scripts/start-all.sh` leave it off.
- **`docker compose config` omits the service unless `--profile outfit` is given.** Phase 6's `compose_env` must run `docker compose --profile outfit config --format json` to read `MUSE2API_API_KEY` and the published port (18610).
- **Keys:** set `MUSE2API_API_KEY` and `MUSE2API_ADMIN_KEY` in `.env` before the first start (the user's `.env` has neither yet). An empty API key makes muse2api generate one inside its volume, which the worker cannot read. The admin key is a superset of the API key in muse2api (`require_api_key` accepts it), so the worker gets only the API key; the API key alone is refused on `/admin/*` when an admin key is set.
- **Chromium sandbox:** the image runs Chromium as uid 1000 with its own sandbox. Docker's default seccomp profile blocks the user namespace it needs ("No usable sandbox!"), and the service crash-looped. The service runs with `seccomp=unconfined`, `no-new-privileges` and `cap_drop: [ALL]`; checked inside the container that the renderers then run in their own user namespace with seccomp mode 2 and without `--no-sandbox`. No fork change was needed. (Alternatives were root, where muse2api adds `--no-sandbox`, or `CAP_SYS_ADMIN`.)
- **Health:** the healthcheck reads `/readyz` and needs `driver.ok` (Chromium up). `/readyz`'s `ready` stays false until an account is imported, so it is not part of the check.
- **Cookie import:** `node scripts/muse2api-import-cookies.mjs <file> [--label L] [--email E]`, and `--replace <account-id>` to refresh. Accepts Cookie-Editor / EditThisCookie JSON, Playwright's `{"cookies": [...]}`, a Netscape cookies.txt, or a one-line `name=value; ...` header. Keeps only `muse.ai` and `*.muse.ai`; expiries in milliseconds become seconds. One name with two values keeps the one on path `/`, then the latest expiry, and names it in the output (muse2api sets every cookie on `.muse.ai` path `/`). Anything that is not a valid cookie name (a pasted request, a broken cookies.txt) is refused, so a value can never be stored or printed as a name. The admin key comes from the environment or from `docker compose --profile outfit config` (so from `.env`), never argv. It prints cookie names only, not even muse2api's masked values (stricter than the plan's "masked cookies"), and warns on missing session cookies (`hatch_sess`, `hatch_gw`, `hatch_vml`, `hatch_native_auth_device`).
- **Backups:** `scripts/state-pack.sh` packs only `postgres_data minio_data clickhouse_data`, so the cookie volume never travels; a test pins that line. After a machine move the cookies are imported again.
- **Not pinned:** muse2api's Dockerfile uses `python:3.12-slim` without a digest (like the parser's). Pinning it is a fork change.
- **Unrelated pre-existing drift:** the env-allowlist test was one loop that stopped at the first failing service, `localization-starter` (`ZEROTTS_VOICE_ID`), so it never checked the services after it. It is now one test per service (`it.each`). That shows the drift that was already there: `localization-starter` (`ZEROTTS_VOICE_ID`), `worker-agents` (`ORIGINAL_VOICE_GAIN`, `SINGING_MODEL`, `STT_MULTILINGUAL`, `TTS_TIMEOUT_SECONDS`, `VOICE_QUEUES_ON_HOST`, `ZEROTTS_INSTANCES`, `ZEROTTS_MODEL_PATH`, `ZEROTTS_THREADS`) and `worker-media` (`ORIGINAL_VOICE_GAIN`) receive variables their allowlists lack. None of them comes from this phase, and none was changed. `muse2api` passes.

## Results

- `node --test scripts/tests/muse2api-import-cookies.test.mjs`: 13 passed.
- `cd services/downloader && pnpm exec jest test/compose-constraints.spec.ts`: 46 passed, 3 failed (the pre-existing allowlist drift above, in localization services); eslint clean, no tsc errors in the spec.
- Live: `docker compose ps muse2api` healthy; `GET /v1/models` with the key lists the three muse models; without the key 401; `/admin/accounts` with the API key 401 when an admin key is set.
