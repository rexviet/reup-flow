// The environment of the agents and media workers when they run on this Mac under pm2 instead of
// in their containers (see scripts/host-localization-worker.mjs). Each takes the settings of its
// own compose service, with the Docker-only addresses replaced (lib/host-voice-env.mjs).
import { hostDemucsDir } from './host-ingest-env.mjs';
import { hostEnv } from './host-voice-env.mjs';
import { join } from 'node:path';

const SERVICES = { agents: 'worker-agents', media: 'worker-media' };

export function workerEnv(role, config, root, base = {}) {
  const service = SERVICES[role];
  if (!service) throw new Error(`unknown host worker role ${role}; expected agents or media`);
  // The speech queues stay with a separate voice worker only when VOICE_QUEUES_ON_HOST is set;
  // otherwise this worker serves them and calls VOICESTUDIO_URL as configured (a LAN machine).
  const env = hostEnv(config, root, base, { service, localVoiceStudio: false });
  // The media worker still registers the separation for older runs; on the host it is the
  // Demucs that scripts/setup-host-demucs.sh installs, never the container's path.
  if (role === 'media') env.DEMUCS_BIN = join(hostDemucsDir(root), 'demucs-host');
  return env;
}
