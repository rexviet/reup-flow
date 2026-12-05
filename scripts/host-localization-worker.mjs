// The agents or media worker (`node scripts/host-localization-worker.mjs agents|media`) as a
// process on this Mac under pm2, in place of the worker-agents / worker-media container. The lite
// stack runs them here (scripts/lite.sh): the agents worker reaches a VoiceStudio in the LAN,
// which a container on Docker Desktop may not, and the media worker encodes with the host ffmpeg.
//
// Settings come from `docker compose config` of the matching service, as for the host speech
// worker, so no secret is copied into a file, an ecosystem file or pm2's saved state.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { workerEnv } from './lib/host-worker-env.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const role = process.argv[2];

async function composeConfig() {
  const { stdout } = await exec('docker', ['compose', 'config', '--format', 'json'], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function main() {
  const python = join(ROOT, 'services/localization/.venv/bin/python');
  if (!existsSync(python))
    throw new Error(`${python} is missing; run \`uv sync\` in services/localization first`);
  const env = workerEnv(role, await composeConfig(), ROOT, process.env);
  const child = spawn(python, ['-m', 'localization.workers.run', role], {
    cwd: join(ROOT, 'services/localization'),
    env,
    stdio: 'inherit',
  });
  // pm2 stops this process with SIGINT/SIGTERM; the worker drains its running activities on the
  // same signals, so pass them on and leave with the worker's own exit code.
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => child.kill(signal));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

// Not guarded by "is this the entry file": under pm2 the entry is pm2's own wrapper.
main().catch(error => {
  console.error(`host ${role ?? '?'} worker: ${error.message}`);
  process.exit(1);
});
