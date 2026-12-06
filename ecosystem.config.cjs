// The parts of the localization stack that run on this Mac, under pm2.
// `scripts/start-all.sh` starts and stops them; to work on one by hand:
//   pm2 logs reup-voice-worker      pm2 reload reup-voice-worker      pm2 stop reup-voice-worker
// REUP_NODE is the Node (22.13+) the scripts run with; start-all.sh sets it.
const interpreter = process.env.REUP_NODE || 'node';

module.exports = {
  apps: [
    {
      // Speech to text and text to speech (the `stt` and `tts` queues). It must be running
      // whenever the agents container has VOICE_QUEUES_ON_HOST=true, or speech tasks wait.
      name: 'reup-voice-worker',
      script: 'scripts/host-voice-worker.mjs',
      interpreter,
      cwd: __dirname,
      autorestart: true,
      // A start that dies within this time counts as a crash; after max_restarts in a row
      // pm2 stops retrying and shows `errored` instead of looping forever.
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      // The worker drains running activities for up to 90 s on SIGTERM; give it longer.
      kill_timeout: 100000,
      time: true,
      // VoiceStudio runs MLX Whisper (scripts/launch-voicestudio.py). It has no `multilingual`
      // mode, so each speech chunk is detected on its own. These win over the same names in the
      // dotenv file, which stay for the containers.
      env: {
        STT_MODEL: 'mlx-whisper',
        STT_MULTILINGUAL: 'false',
      },
    },
    {
      // Splits the voice from the music (the `ingest` queue) with Demucs on this Mac's GPU. It
      // must be running whenever a run is to get past its ingest. Needs
      // scripts/setup-host-demucs.sh to have been run once.
      name: 'reup-ingest-worker',
      script: 'scripts/host-ingest-worker.mjs',
      interpreter,
      cwd: __dirname,
      autorestart: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      // The worker drains a running separation for up to 60 s on SIGTERM; give it longer.
      kill_timeout: 100000,
      time: true,
    },
    {
      // Opens HyperFrames Studio for each project that becomes ready for review.
      name: 'reup-review-auto-open',
      script: 'scripts/review-auto-open.mjs',
      interpreter,
      cwd: __dirname,
      autorestart: true,
      min_uptime: '10s',
      max_restarts: 20,
      restart_delay: 3000,
      kill_timeout: 20000,
      time: true,
    },
    {
      // Final renders of approved review projects, review scans, Studio open requests from
      // the dashboard and the heartbeat. A render can run for minutes: on SIGTERM the worker
      // waits up to 60 s, hands the row back to the queue and kills the renderer, so pm2
      // must not cut in before that (pm2's default is about 1.6 s).
      name: 'reup-review-worker',
      script: 'scripts/review-worker.mjs',
      interpreter,
      cwd: __dirname,
      autorestart: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      kill_timeout: 90000,
      // pm2 would otherwise kill the whole process tree at once, which ends the renderer
      // before the worker can wait for it and return the row to the queue.
      treekill: false,
      time: true,
      // The full stack leaves rendering to the Windows PC (docs/windows-render-worker.md), so this
      // worker does everything else. scripts/lite.sh sets REVIEW_WORKER_ROLES=all: the lite stack
      // has one machine and renders here.
      // "Save to folder" writes only under REVIEW_WORKER_EXPORT_ROOT (an existing absolute
      // directory), taken from the shell that runs start-all.sh; unset, those requests wait.
      env: {
        REVIEW_WORKER_ROLES: process.env.REVIEW_WORKER_ROLES || 'studio',
        ...(process.env.REVIEW_WORKER_EXPORT_ROOT
          ? { REVIEW_WORKER_EXPORT_ROOT: process.env.REVIEW_WORKER_EXPORT_ROOT }
          : {}),
      },
    },
    {
      // Product match requests from the dashboard's product page: Chinese keywords from the
      // Localizer's LLM, a Douyin search with the parser's cookie, SigLIP on this Mac's GPU.
      // One request at a time, one instance (it holds a lock). Needs `uv sync` in
      // services/product-match and the src/Douyin_Spider submodule. Settings come from
      // `docker compose config` (services/product-match/src/product_match/worker.py).
      name: 'reup-product-match-worker',
      script: 'services/product-match/.venv/bin/product-match-worker',
      interpreter: 'services/product-match/.venv/bin/python',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      // Loading SigLIP and OWLv2 takes a while, longer the first time (download).
      min_uptime: '60s',
      max_restarts: 10,
      restart_delay: 5000,
      // On SIGINT the worker finishes the request in hand and posts it before it leaves, so a
      // stop or reload of this app can take minutes. After 10 minutes (the downloader's lease)
      // pm2 kills it; the request is then handed out again, which is safe.
      kill_timeout: 600000,
      time: true,
      env: { PYTHONUNBUFFERED: '1' },
    },
    {
      // Outfit tool jobs from the dashboard's #/outfit tab: image edits and image-to-video
      // through the project's provider (muse2api), cut frames and the final join with ffmpeg.
      // One job at a time, one instance (it holds a lock). Needs `uv sync` in
      // services/localization, MUSE2API_API_KEY in .env and muse2api running
      // (`docker compose up -d muse2api`). Settings come from `docker compose --profile
      // outfit config` (services/localization/src/localization/outfit/worker.py).
      name: 'reup-outfit-worker',
      script: 'services/localization/.venv/bin/outfit-worker',
      interpreter: 'services/localization/.venv/bin/python',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      // On SIGINT the worker finishes the job in hand (a video can take 20 minutes) and posts
      // it before it leaves. After 30 minutes (the downloader's lease) pm2 kills it; the job
      // is then handed out again.
      kill_timeout: 1800000,
      time: true,
      env: { PYTHONUNBUFFERED: '1' },
    },
    // The agents and media workers, in place of their containers. Only the lite stack runs
    // them here: scripts/start-all.sh starts them when REUP_LOC_WORKERS_ON_HOST=1
    // (scripts/lite.sh sets it), and the full stack keeps them in Docker.
    ...['agents', 'media'].map(role => ({
      name: `reup-${role}-worker`,
      script: 'scripts/host-localization-worker.mjs',
      args: [role],
      interpreter,
      cwd: __dirname,
      autorestart: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      // The worker drains running activities for up to 90 s on SIGTERM; give it longer.
      kill_timeout: 100000,
      time: true,
    })),
  ],
};
