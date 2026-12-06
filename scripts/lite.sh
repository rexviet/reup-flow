#!/usr/bin/env bash
# The lightweight stack: Postgres on Supabase, objects on R2, Temporal as one dev-server
# container, no Langfuse (docker-compose.lite.yml). Settings: .env plus .env.lite.
#
#   scripts/lite.sh init                  create the database and role on Supabase, then migrate
#   scripts/lite.sh migrate               apply new migrations (backs up and verifies a restore first)
#   scripts/lite.sh start [--no-build] [--no-host]
#   scripts/lite.sh stop | status | reload
#   scripts/lite.sh down                  stop everything of the lite stack (volumes kept)
#   scripts/lite.sh compose <args...>     any docker compose command against the lite stack
#
# start/stop/status/reload are scripts/start-all.sh run against the lite compose file, so the
# host processes under pm2 (speech, Demucs ingest, review, product match) are the same ones,
# plus the agents and media workers, which the full stack runs in Docker.
# They read the stack through `docker compose config`, which follows COMPOSE_FILE; restart or
# reload them through this script, not a bare `pm2 reload`, or they read the full stack again.
#
# The full stack (docker-compose.yml) uses the same loopback ports, so only one runs at a time.
set -euo pipefail
cd "$(dirname "$0")/.."

export COMPOSE_FILE=docker-compose.lite.yml
export COMPOSE_ENV_FILES=.env,.env.lite
# One machine: the review worker renders as well as serving Studio (the full stack leaves
# rendering to the Windows PC).
export REVIEW_WORKER_ROLES=all
# worker-agents and worker-media run on this Mac under pm2 (reup-agents-worker,
# reup-media-worker): their compose services stay defined for their settings, never started.
export REUP_SERVICES="nest web localization-starter review-bridge"
export REUP_LOC_WORKERS_ON_HOST=1
export REUP_HOST_PORTS=7233

die() { echo "error: $*" >&2; exit 1; }

REQUIRED=(SUPABASE_PROJECT_REF SUPABASE_POOLER_HOST SUPABASE_DB_PASSWORD
  SUPABASE_LOCALIZATION_DB_PASSWORD R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY)

# The last assignment of KEY in .env.lite, unquoted.
lite_value() {
  sed -n "s/^$1=//p" .env.lite | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

check_env() {
  [ -f .env ] || die ".env is missing (application settings); run scripts/bootstrap.sh or copy .env.example"
  [ -f .env.lite ] || die ".env.lite is missing: cp .env.lite.example .env.lite and fill it in"
  local missing=() key value
  for key in "${REQUIRED[@]}"; do
    value=$(lite_value "$key")
    [ -n "$value" ] || missing+=("$key")
  done
  [ ${#missing[@]} -eq 0 ] || die "empty in .env.lite: ${missing[*]}"
  for key in SUPABASE_DB_PASSWORD SUPABASE_LOCALIZATION_DB_PASSWORD; do
    [[ "$(lite_value "$key")" =~ ^[A-Za-z0-9]+$ ]] \
      || die "$key must be letters and digits only (it goes into a connection URL as it is)"
  done
}

full_stack_running() {
  [ -n "$(docker ps -q --filter label=com.docker.compose.project=reup-flow)" ]
}

ACTION="${1:-start}"
[ $# -gt 0 ] && shift

case "$ACTION" in
  init)
    check_env
    docker compose up -d postgres
    docker compose exec -T postgres sh /init-db.sh
    scripts/apply-migrations.sh
    ;;
  migrate)
    check_env
    docker compose up -d postgres
    scripts/apply-migrations.sh
    ;;
  start)
    check_env
    if full_stack_running; then
      die "the full stack (project reup-flow) is running on the same ports; stop it first: scripts/start-all.sh stop && docker compose -p reup-flow stop"
    fi
    exec scripts/start-all.sh start "$@"
    ;;
  stop|status|reload)
    check_env
    exec scripts/start-all.sh "$ACTION" "$@"
    ;;
  down)
    check_env
    scripts/start-all.sh stop "$@"
    docker compose down
    ;;
  compose)
    check_env
    exec docker compose "$@"
    ;;
  -h|--help) sed -n '2,18p' "$0" ;;
  *) die "unknown action: $ACTION (see scripts/lite.sh --help)" ;;
esac
