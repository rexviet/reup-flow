#!/usr/bin/env bash
# Start (or stop) the whole localization stack: Docker services first, then the host
# processes, which run under pm2.
#
#   scripts/start-all.sh [start] [--no-build] [--no-host]
#   scripts/start-all.sh stop [--no-host]
#   scripts/start-all.sh reload        reload the host processes (zero-downtime restart)
#   scripts/start-all.sh status
#
# start   Docker: infrastructure, localization-starter, worker-agents, worker-media and
#         review-bridge (the `review` profile). Host, under pm2 (ecosystem.config.cjs):
#           reup-voice-worker      the stt and tts queues, next to VoiceStudio (not
#                                  started when VOICE_QUEUES_ON_HOST=false: the agents
#                                  container serves them and calls VOICESTUDIO_URL itself,
#                                  e.g. a VoiceStudio on another machine in the LAN)
#           reup-ingest-worker     the ingest queue: Demucs on the GPU (run
#                                  scripts/setup-host-demucs.sh once first)
#           reup-review-auto-open  opens HyperFrames Studio for each ready project
#           reup-review-worker     final renders of approved projects, review scans,
#                                  dashboard "open Studio" requests and the heartbeat
#           reup-agents-worker, reup-media-worker  only with REUP_LOC_WORKERS_ON_HOST=1
#                                  (scripts/lite.sh): the worker-agents and worker-media
#                                  queues on this Mac, their containers removed
#           reup-product-match-worker  product match requests: Douyin search and SigLIP
#                                  (run `uv sync` in services/product-match once first);
#                                  a stop or reload waits for its request (up to 10 min)
#           reup-outfit-worker     outfit tool jobs, only when MUSE2API_API_KEY is set in
#                                  .env (run `uv sync` in services/localization once first);
#                                  the muse2api gateway itself is started on its own:
#                                  `docker compose up -d muse2api`; a stop or reload waits
#                                  for its job (up to 30 min)
#         The watcher used to be a macOS LaunchAgent; if that is still loaded it is stopped
#         first, so two watchers never open the same project.
# stop    Stops the host processes and Studio, then the Docker services this script started.
#         Volumes and queued state are kept. Speech tasks wait in Temporal until the voice
#         worker is started again.
# reload  pm2 reload of the host processes, e.g. after changing worker code.
# status  The Docker services, the pm2 processes and whether VoiceStudio answers.
#
# --no-build  Reuse the images already built.
# --no-host   Docker only; leave the pm2 processes alone.
#
# Day to day: `pm2 logs reup-voice-worker`, `pm2 reload <name>`, `pm2 stop <name>`.
# Targeted `up` on purpose: an untargeted `docker compose up -d` also starts services
# that should stay off while testing (see README).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

ACTION=start
BUILD=--build
HOST=1
while [ $# -gt 0 ]; do
  case "$1" in
    start|stop|status|reload) ACTION="$1"; shift ;;
    --no-build) BUILD=""; shift ;;
    --no-host) HOST=0; shift ;;
    -h|--help) sed -n '2,37p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
die() { echo "error: $*" >&2; exit 1; }

# The localization services, in the order they depend on each other. Compose pulls in
# Postgres, Redis, Temporal and MinIO through `depends_on`.
# scripts/lite.sh sets REUP_SERVICES and REUP_HOST_PORTS for docker-compose.lite.yml.
read -r -a SERVICES <<< "${REUP_SERVICES:-localization-starter worker-agents worker-media review-bridge}"
read -r -a HOST_PORTS <<< "${REUP_HOST_PORTS:-7233 9000}"
DC=(docker compose --profile review)
HOST_APPS=(reup-voice-worker reup-ingest-worker reup-review-auto-open reup-review-worker reup-product-match-worker)
# The agents and media workers run under pm2 instead of in Docker when REUP_LOC_WORKERS_ON_HOST=1
# (scripts/lite.sh); the full stack keeps them in their containers.
LOC_APPS=(reup-agents-worker reup-media-worker)
LOC_ON_HOST=${REUP_LOC_WORKERS_ON_HOST:-0}
# The outfit worker runs only once the muse2api key is set (the outfit tool is opt-in).
OUTFIT_APPS=(reup-outfit-worker)
VOICESTUDIO_PROBE=/.well-known/voicestudio-speech
LAUNCH_AGENT=com.reup-flow.review-auto-open

need_docker() {
  command -v docker >/dev/null 2>&1 || die "docker is not installed"
  docker info >/dev/null 2>&1 || die "the Docker daemon is not running (open Docker Desktop)"
}

need_pm2() {
  command -v pm2 >/dev/null 2>&1 || die "pm2 is not installed (npm install -g pm2)"
}

# The Studio and the watcher need Node 22.13 or newer, and the shell's default node is not
# always that (nvm). Picks the first that is.
node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; }
find_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" \
    $(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -rV); do
    [ -n "$candidate" ] && [ -x "$candidate" ] && node_ok "$candidate" && { echo "$candidate"; return; }
  done
  return 1
}

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

wait_for() { # <description> <seconds> <command...>
  local what="$1" seconds="$2"; shift 2
  for _ in $(seq 1 "$seconds"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  die "$what did not become ready within ${seconds}s"
}

# A VoiceStudio shared on the LAN with a PIN wants it in a header. The header goes through a
# file descriptor, so the PIN never shows on a command line.
voicestudio_up() {
  if [ -n "${VOICESTUDIO_PIN:-}" ]; then
    curl -fsS -m 5 -H @<(printf 'X-OmniVoice-Pin: %s\n' "$VOICESTUDIO_PIN") "$VOICESTUDIO_URL" >/dev/null 2>&1
  else
    curl -fsS -m 5 "$VOICESTUDIO_URL" >/dev/null 2>&1
  fi
}

# Where the speech queues are served, as worker-agents is configured: by reup-voice-worker on
# this Mac next to a local VoiceStudio (VOICE_QUEUES_ON_HOST=true), or by the agents worker
# itself, which then calls VOICESTUDIO_URL (a VoiceStudio elsewhere in the LAN).
# Sets VOICE_ON_HOST (1/0), VOICESTUDIO_URL (the probe address), VOICESTUDIO_PIN (the LAN
# share PIN, may be empty) and START_APPS (the pm2 apps this stack runs).
voice_placement() {
  local placement base
  placement=$("${DC[@]}" config --format json | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      const e = JSON.parse(s).services?.["worker-agents"]?.environment ?? {};
      const onHost = String(e.VOICE_QUEUES_ON_HOST ?? "false").toLowerCase() === "true";
      console.log([onHost ? 1 : 0, (e.VOICESTUDIO_URL ?? "").replace(/\/+$/, ""),
        e.VOICESTUDIO_PIN ?? ""].join("\n"));
    })') || die "could not read the compose config"
  { read -r VOICE_ON_HOST; read -r base; read -r VOICESTUDIO_PIN || true; } <<< "$placement"
  if [ "$VOICE_ON_HOST" = 1 ]; then
    VOICESTUDIO_URL="http://127.0.0.1:3900$VOICESTUDIO_PROBE"
    VOICESTUDIO_PIN=""
  else
    [ -n "$base" ] || die "VOICE_QUEUES_ON_HOST=false but VOICESTUDIO_URL is empty"
    VOICESTUDIO_URL="$base$VOICESTUDIO_PROBE"
  fi
  START_APPS=("${HOST_APPS[@]:1}")
  [ "$VOICE_ON_HOST" = 1 ] && START_APPS=(reup-voice-worker "${START_APPS[@]}")
  [ "$LOC_ON_HOST" = 1 ] && START_APPS+=("${LOC_APPS[@]}")
  outfit_enabled && START_APPS+=("${OUTFIT_APPS[@]}")
  return 0
}

# Whether .env sets MUSE2API_API_KEY (read through the `outfit` profile, which defines the
# muse2api service). The key itself is not printed.
outfit_enabled() {
  "${DC[@]}" --profile outfit config --format json 2>/dev/null | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      let e = {};
      try { e = JSON.parse(s).services?.muse2api?.environment ?? {}; } catch {}
      process.exit(String(e.MUSE2API_API_KEY ?? "").trim() ? 0 : 1);
    })'
}

# START_APPS for pm2's --only.
start_list() { (IFS=,; echo "${START_APPS[*]}"); }

# How many `worker <role> serving queues` lines the app's pm2 logs hold. Python logs to stderr,
# so both logs are read; only a line written after this start counts (an older proves nothing).
served_count() { # <app> <role>
  local paths
  paths=$(pm2_field "$1" pm2_env.pm_out_log_path; pm2_field "$1" pm2_env.pm_err_log_path)
  [ -n "$paths" ] || { echo 0; return; }
  # shellcheck disable=SC2086 # pm2's log paths have no spaces
  cat $paths 2>/dev/null | grep -c "worker $2 serving queues" || true
}

pm2_field() { # <app> <jq-like path in pm2 jlist>: prints one field, empty if the app is unknown
  pm2 jlist 2>/dev/null | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      const i = s.indexOf("["); const apps = JSON.parse(s.slice(i));
      const a = apps.find(x => x.name === process.argv[1]); if (!a) return;
      const v = process.argv[2].split(".").reduce((o, k) => o?.[k], a); if (v != null) console.log(v);
    })' "$1" "$2"
}

host_start() {
  need_pm2
  NODE=$(find_node) || die "Node 22.13+ was not found (the Studio watcher needs it)"
  voice_placement
  if [ "$VOICE_ON_HOST" = 1 ]; then
    if ! voicestudio_up; then
      echo "VoiceStudio does not answer on $VOICESTUDIO_URL: starting it (MLX Whisper, patched runtime)"
      python3 scripts/launch-voicestudio.py || die "VoiceStudio did not start; see: scripts/launch-voicestudio.py --check"
    fi
    voicestudio_up || die "VoiceStudio does not answer on $VOICESTUDIO_URL"
  else
    voicestudio_up || die "VoiceStudio does not answer on $VOICESTUDIO_URL (VOICE_QUEUES_ON_HOST=false: the agents worker calls it)"
    echo "speech (stt, tts) is served by the agents worker, VoiceStudio at $VOICESTUDIO_URL"
    # A voice worker left from an earlier start would poll the same queues against a
    # VoiceStudio that is not on this Mac.
    [ -n "$(pm2_field reup-voice-worker name)" ] && pm2 stop reup-voice-worker >/dev/null || true
  fi
  for port in "${HOST_PORTS[@]}"; do
    wait_for "Docker port 127.0.0.1:$port" 60 port_open "$port"
  done

  # The watcher moves from the LaunchAgent to pm2.
  if [ "$(uname)" = Darwin ] && launchctl print "gui/$(id -u)/$LAUNCH_AGENT" >/dev/null 2>&1; then
    echo "stopping the $LAUNCH_AGENT LaunchAgent: pm2 runs the watcher now"
    python3 scripts/install-review-auto-open.py stop
  fi

  # The Python workers among START_APPS, each with its role, the count of its serving lines
  # before this start and a hint for when it fails.
  local workers=() before=() i app role
  for app in "${START_APPS[@]}"; do
    case "$app" in reup-voice-worker|reup-ingest-worker|reup-agents-worker|reup-media-worker)
      workers+=("$app") ;;
    esac
  done
  for i in "${!workers[@]}"; do
    role=${workers[$i]#reup-}; role=${role%-worker}
    before[$i]=$(served_count "${workers[$i]}" "$role")
  done

  REUP_NODE="$NODE" pm2 startOrReload ecosystem.config.cjs --update-env --only "$(start_list)" >/dev/null

  for i in "${!workers[@]}"; do
    app=${workers[$i]}; role=${app#reup-}; role=${role%-worker}
    echo "waiting for $app to serve its queues"
    local ready=0 hint=""
    [ "$role" = ingest ] && hint=" (has scripts/setup-host-demucs.sh been run?)"
    for _ in $(seq 1 "${REUP_WORKER_WAIT_SECONDS:-90}"); do
      [ "$(pm2_field "$app" pm2_env.status)" = errored ] \
        && die "$app failed to start$hint; see: pm2 logs $app --lines 50"
      if [ "$(served_count "$app" "$role")" -gt "${before[$i]}" ]; then
        echo "$app is serving its queues"
        ready=1
        break
      fi
      sleep 1
    done
    [ "$ready" = 1 ] || die "$app did not report serving its queues; see: pm2 logs $app --lines 50"
  done
}

case "$ACTION" in
  start)
    say "checking Docker"
    need_docker
    [ -f .env ] || die ".env is missing; run scripts/bootstrap.sh first"

    say "starting Docker services"
    "${DC[@]}" up -d $BUILD "${SERVICES[@]}"

    if [[ " ${SERVICES[*]} " == *" review-bridge "* ]]; then
      say "waiting for review-bridge to be healthy"
      for _ in $(seq 1 30); do
        state=$(docker inspect --format '{{.State.Health.Status}}' \
          "$("${DC[@]}" ps -q review-bridge)" 2>/dev/null || echo starting)
        [ "$state" = healthy ] && break
        sleep 2
      done
      [ "${state:-}" = healthy ] || die "review-bridge is not healthy: ${state:-unknown}"
    fi

    if [ "$LOC_ON_HOST" = 1 ]; then
      # Their queues are served under pm2 now; a container left running would serve them twice.
      "${DC[@]}" rm -sf worker-agents worker-media >/dev/null 2>&1 || true
    fi

    if [ "$HOST" = 1 ]; then
      say "starting the host processes (pm2)"
      host_start
    fi
    say "ready"
    "${DC[@]}" ps "${SERVICES[@]}"
    if [ "$HOST" = 1 ]; then pm2 ls; fi
    ;;
  reload)
    need_pm2
    NODE=$(find_node) || die "Node 22.13+ was not found"
    need_docker
    voice_placement
    REUP_NODE="$NODE" pm2 reload ecosystem.config.cjs --update-env --only "$(start_list)"
    ;;
  stop)
    if [ "$HOST" = 1 ] && command -v pm2 >/dev/null 2>&1; then
      say "stopping the host processes and Studio"
      for app in "${HOST_APPS[@]}" "${LOC_APPS[@]}" "${OUTFIT_APPS[@]}"; do
        [ -n "$(pm2_field "$app" name)" ] && pm2 stop "$app" >/dev/null || true
      done
      NODE=$(find_node || true)
      [ -n "$NODE" ] && "$NODE" scripts/review-studio.mjs stop || true
    fi
    say "stopping Docker services"
    need_docker
    "${DC[@]}" stop "${SERVICES[@]}"
    ;;
  status)
    need_docker
    "${DC[@]}" ps "${SERVICES[@]}"
    say "host processes (pm2)"
    if command -v pm2 >/dev/null 2>&1; then
      for app in "${HOST_APPS[@]}" "${LOC_APPS[@]}" "${OUTFIT_APPS[@]}"; do
        printf '%-26s %s\n' "$app" "$(pm2_field "$app" pm2_env.status || true)"
      done
    else
      echo "pm2 is not installed"
    fi
    voice_placement
    if [ "$VOICE_ON_HOST" = 1 ]; then where="reup-voice-worker on this Mac"
    elif [ "$LOC_ON_HOST" = 1 ]; then where="reup-agents-worker on this Mac"
    else where="the agents container"; fi
    echo "speech (stt, tts): $where"
    voicestudio_up && echo "VoiceStudio: answering on $VOICESTUDIO_URL" \
      || echo "VoiceStudio: NOT answering on $VOICESTUDIO_URL"
    if [ "$(uname)" = Darwin ] && launchctl print "gui/$(id -u)/$LAUNCH_AGENT" >/dev/null 2>&1; then
      echo "warning: the $LAUNCH_AGENT LaunchAgent is still loaded and would run a second watcher"
    fi
    ;;
esac
