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
      // The OpenAI alias uses VoiceStudio's active ASR engine. A concrete engine id can
      // be rejected after VoiceStudio changes its active engine. The standard API has no
      // `multilingual` extension, so each chunk detects its language separately. These
      // values win over the dotenv file when the worker reads compose configuration.
      env: {
        STT_MODEL: 'whisper-1',
        STT_MULTILINGUAL: 'false',
        // Three ZeroTTS instances (ZEROTTS_THREADS onnxruntime threads each) speak three
        // lines at once; the `tts` queue takes as many tasks as there are instances.
        ZEROTTS_INSTANCES: '3',
        TTS_CONCURRENCY: '3',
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
      // Reads subtitle frames with RapidOCR on this Mac's CPU for the hybrid subtitle reader
      // (SUBTITLE_READER=hybrid in the agents container, which calls it on HOST_OCR_URL). It
      // must be running whenever that reader is on, or subtitle reads retry until it is.
      // Needs scripts/setup-host-ocr.sh to have been run once.
      name: 'reup-host-ocr',
      script: 'scripts/host-ocr-server.py',
      interpreter: `${__dirname}/services/localization/.host-ocr/env/bin/python`,
      cwd: __dirname,
      autorestart: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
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
      // The Windows PC renders (docs/windows-render-worker.md), so this worker does everything
      // else. To render here again, comment this line out and restart the app (section 7).
      // "Save to folder" writes only under REVIEW_WORKER_EXPORT_ROOT (an existing absolute
      // directory), taken from the shell that runs start-all.sh; unset, those requests wait.
      env: {
        REVIEW_WORKER_ROLES: 'studio',
        ...(process.env.REVIEW_WORKER_EXPORT_ROOT
          ? { REVIEW_WORKER_EXPORT_ROOT: process.env.REVIEW_WORKER_EXPORT_ROOT }
          : {}),
      },
    },
  ],
};
