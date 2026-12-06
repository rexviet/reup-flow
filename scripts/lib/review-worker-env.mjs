// The environment of the review worker (see scripts/review-worker.mjs).
import { join } from 'node:path';
import { hostEnv } from './host-voice-env.mjs';

/**
 * Host environment of the speech worker plus the settings only the review worker reads.
 * `base` is what the process inherits; `node` runs the Studio helper and `hyperframes` is the
 * pinned renderer's entry file.
 */
export function workerEnv(config, root, base, { node, hyperframes }) {
  // VoiceStudio is on this Mac only when the stack says the speech queues are served here;
  // otherwise (lite: a VoiceStudio in the LAN) the heartbeat must probe the configured address.
  const flag = config.services?.['worker-agents']?.environment?.VOICE_QUEUES_ON_HOST;
  const voiceOnHost = String(flag ?? 'false').toLowerCase() === 'true';
  const env = hostEnv(config, root, base, { localVoiceStudio: voiceOnHost });
  env.REVIEW_WORKER_DATA_ROOT = join(root, 'data/review');
  env.FINAL_RENDER_WORKERS = base.FINAL_RENDER_WORKERS ?? env.FINAL_RENDER_WORKERS ?? '2';
  env.REVIEW_WORKER_MIN_FREE_GB =
    base.REVIEW_WORKER_MIN_FREE_GB ?? env.REVIEW_WORKER_MIN_FREE_GB ?? '5';
  env.REVIEW_WORKER_NODE = node;
  env.HYPERFRAMES_BIN = hyperframes;
  env.REVIEW_WORKER_STUDIO_SCRIPT = join(root, 'scripts/review-studio-request.mjs');
  // Set in pm2's env (ecosystem.config.cjs) to split work with a Windows render machine;
  // unset, the worker does everything under the name the dashboard reads. The export root is
  // where "save to folder" writes on this Mac; unset, those requests wait. FFMPEG_BIN (an
  // absolute path) is the ffmpeg of posters and thumbnails; unset, the worker looks on PATH and
  // then in /opt/homebrew/bin and /usr/local/bin, so a bare pm2 PATH still finds it.
  // COMPOSE_FILE and COMPOSE_ENV_FILES select the stack (scripts/lite.sh sets them): the Studio
  // helper runs `docker compose exec review-bridge`, which must reach the same stack that
  // this worker's settings came from, not the default one.
  for (const key of ['REVIEW_WORKER_ROLES', 'REVIEW_WORKER_NAME', 'FINAL_RENDER_GPU',
    'REVIEW_WORKER_EXPORT_ROOT', 'FFMPEG_BIN', 'COMPOSE_FILE', 'COMPOSE_ENV_FILES'])
    if (base[key] !== undefined) env[key] = base[key];
  return env;
}
