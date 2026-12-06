#!/usr/bin/env bash
# Where scripts/start-all.sh serves the speech queues: on this Mac (reup-voice-worker next to a
# local VoiceStudio) or in the agents container, which calls a VoiceStudio elsewhere in the LAN.
# docker, pm2, curl and python3 are fakes; Node and a real listening port stand in for the rest.
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
listener_pid=
cleanup() { [ -n "$listener_pid" ] && kill "$listener_pid" 2>/dev/null; rm -rf "$scratch"; }
trap cleanup EXIT

# A real port for the "Docker port is open" wait.
node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>console.log(s.address().port))' \
  > "$scratch/port" &
listener_pid=$!; disown "$listener_pid"
for _ in $(seq 1 50); do [ -s "$scratch/port" ] && break; sleep 0.1; done
export REUP_HOST_PORTS; REUP_HOST_PORTS=$(cat "$scratch/port")
export REUP_SERVICES="worker-agents"
export FAKE="$scratch"

cat > "$scratch/docker" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  info) exit 0 ;;
  *'--profile outfit config --format json'*)
    # muse2api is defined only under its profile; its key comes from .env.
    printf '{"services":{"muse2api":{"environment":{"MUSE2API_API_KEY":"%s"}}}}\n' "${MUSE_KEY:-}" ;;
  *' config --format json'*)
    printf '{"services":{"worker-agents":{"environment":{"VOICE_QUEUES_ON_HOST":"%s","VOICESTUDIO_URL":"%s","VOICESTUDIO_PIN":"%s"}}}}\n' \
      "$VOICE_ON_HOST" "$VOICE_URL" "${VOICE_PIN:-}" ;;
  *' up '*|*' ps '*|*' ps') exit 0 ;;
  *' rm -sf '*) echo "$*" >> "$FAKE/docker.calls" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
FAKE

cat > "$scratch/pm2" <<'FAKE'
#!/usr/bin/env bash
log() { echo "$FAKE/$1.log"; }
case "$1" in
  jlist)
    printf '['
    sep=
    for app in reup-voice-worker reup-ingest-worker reup-agents-worker reup-media-worker; do
      [ -f "$FAKE/$app.started" ] || continue
      printf '%s{"name":"%s","pm2_env":{"status":"online","pm_out_log_path":"%s","pm_err_log_path":"%s"}}' \
        "$sep" "$app" "$(log $app)" "$(log $app)"
      sep=,
    done
    echo ']' ;;
  startOrReload)
    echo "$*" >> "$FAKE/pm2.calls"
    only=
    for arg in "$@"; do case "$arg" in --only=*) only="${arg#--only=}" ;; esac; done
    prev=
    for arg in "$@"; do [ "$prev" = --only ] && only="$arg"; prev="$arg"; done
    wants() { [ -z "$only" ] || [[ ",$only," == *",$1,"* ]]; }
    # The Python workers log `worker <role> serving queues [...]` once they poll.
    for role in voice ingest agents media; do
      app="reup-$role-worker"
      wants "$app" || continue
      touch "$FAKE/$app.started"
      [ "$app" = "${FAKE_SILENT:-}" ] && continue
      echo "INFO:__main__:worker $role serving queues ['q']" >> "$(log $app)"
    done ;;
  *) echo "$*" >> "$FAKE/pm2.calls" ;;
esac
FAKE

cat > "$scratch/curl" <<'FAKE'
#!/usr/bin/env bash
url="${*: -1}"
echo "$url" >> "$FAKE/curl.calls"
# Headers given as -H @file: record them, and never accept one on the command line.
prev=
for arg in "$@"; do
  if [ "$prev" = -H ]; then
    case "$arg" in @*) cat "${arg#@}" >> "$FAKE/headers.calls" ;; *) echo "INLINE $arg" >> "$FAKE/headers.calls" ;; esac
  fi
  prev="$arg"
done
[ "$url" = "$CURL_OK" ]
FAKE

cat > "$scratch/python3" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/python3.calls"
exit 1
FAKE
chmod +x "$scratch"/{docker,pm2,curl,python3}

run() { # <expected exit code>
  rm -f "$scratch"/*.calls "$scratch"/*.started "$scratch"/*.log
  local code=0
  PATH="$scratch:$PATH" bash scripts/start-all.sh start --no-build > "$scratch/out" 2>&1 || code=$?
  [ "$code" = "$1" ] || { cat "$scratch/out"; echo "FAIL: expected exit $1, got $code"; exit 1; }
}
fail() { cat "$scratch/out"; echo "FAIL: $*"; exit 1; }
calls() { cat "$scratch/$1.calls" 2>/dev/null || true; }

# 1. Speech in the container, VoiceStudio in the LAN and answering.
export VOICE_ON_HOST=false VOICE_URL=http://192.168.1.50:3900
export CURL_OK=http://192.168.1.50:3900/.well-known/voicestudio-speech
run 0
calls curl | grep -qxF "$CURL_OK" || fail "LAN VoiceStudio was not checked"
calls curl | grep -q 127.0.0.1 && fail "the local VoiceStudio was checked"
calls python3 | grep -q launch-voicestudio && fail "a local VoiceStudio was launched"
calls pm2 | grep '^startOrReload' | grep -q reup-voice-worker && fail "pm2 started the voice worker"
calls pm2 | grep '^startOrReload' | grep -q reup-ingest-worker || fail "pm2 did not start the ingest worker"
calls pm2 | grep '^startOrReload' | grep -q reup-agents-worker && fail "the full stack started a host agents worker"
calls docker | grep -q 'rm -sf' && fail "the full stack removed its worker containers"

calls headers | grep -q . && fail "a header was sent without a PIN"

# 1b. A LAN VoiceStudio shared with a PIN is asked with it, never on the command line.
export VOICE_PIN=4821
run 0
calls headers | grep -qxF "X-OmniVoice-Pin: 4821" || fail "the PIN header was not sent"
calls headers | grep -q INLINE && fail "the PIN was put on the curl command line"
grep -qF 4821 "$scratch/out" && fail "the PIN was printed"
unset VOICE_PIN

# 2. Same, but the LAN VoiceStudio does not answer: nothing starts on the host.
export CURL_OK=none
run 1
grep -qF "http://192.168.1.50:3900" "$scratch/out" || fail "the error does not name the LAN URL"
calls pm2 | grep -q '^startOrReload' && fail "pm2 started apps without a VoiceStudio"

# 3. Default: speech on this Mac, next to the local VoiceStudio.
export VOICE_ON_HOST=true VOICE_URL=http://192.168.1.50:3900
export CURL_OK=http://127.0.0.1:3900/.well-known/voicestudio-speech
run 0
calls curl | grep -qxF "$CURL_OK" || fail "the local VoiceStudio was not checked"
[ -f "$scratch/reup-voice-worker.started" ] || fail "the voice worker was not started"
for app in reup-ingest-worker reup-review-auto-open reup-review-worker reup-product-match-worker; do
  calls pm2 | grep '^startOrReload' | grep -q "$app" || fail "pm2 left $app out"
done

calls pm2 | grep '^startOrReload' | grep -q reup-outfit-worker && fail "the outfit worker started without a muse2api key"

# 3b. With MUSE2API_API_KEY in .env the outfit worker starts too.
export MUSE_KEY=k-muse-secret
run 0
calls pm2 | grep '^startOrReload' | grep -q reup-outfit-worker || fail "pm2 left reup-outfit-worker out"
unset MUSE_KEY

# 4. The lite stack: agents and media run under pm2, their containers are removed, and the
#    agents worker serves speech against the LAN VoiceStudio.
export REUP_LOC_WORKERS_ON_HOST=1 VOICE_ON_HOST=false
export CURL_OK=http://192.168.1.50:3900/.well-known/voicestudio-speech
run 0
calls docker | grep -q 'rm -sf worker-agents worker-media' || fail "the worker containers were left running"
for app in reup-agents-worker reup-media-worker reup-ingest-worker; do
  [ -f "$scratch/$app.started" ] || fail "$app was not started"
  grep -qF "$app is serving" "$scratch/out" || fail "start did not wait for $app"
done
[ -f "$scratch/reup-voice-worker.started" ] && fail "the voice worker was started"

# 5. A worker that never reports serving its queues fails the start, naming it.
export FAKE_SILENT=reup-media-worker REUP_WORKER_WAIT_SECONDS=2
run 1
grep -qF "reup-media-worker did not report serving its queues" "$scratch/out" || fail "a silent worker was not reported"
unset REUP_LOC_WORKERS_ON_HOST FAKE_SILENT REUP_WORKER_WAIT_SECONDS

echo 'PASS: LAN VoiceStudio, unreachable VoiceStudio, default host voice, outfit worker opt-in, agents and media under pm2'
