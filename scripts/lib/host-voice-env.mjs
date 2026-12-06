// The environment the host speech worker runs with (see scripts/host-voice-worker.mjs).
import { basename, join } from 'node:path';

const SERVICE = 'worker-agents';

/** The host port Docker publishes `target` of `service` on, or `fallback`. */
export function publishedPort(config, service, target, fallback) {
  const ports = config.services?.[service]?.ports ?? [];
  const found = ports.find(p => Number(p.target) === target && p.published);
  return found ? String(found.published) : String(fallback);
}

/**
 * The environment of the host worker. `config` is the parsed `docker compose config --format
 * json`; `base` is what the process itself inherits (PATH, HOME, ...). `service` is the compose
 * service whose settings it takes. `localVoiceStudio` (the speech worker) points VoiceStudio at
 * this Mac and claims the speech queues; without it both are kept as the service has them.
 */
export function hostEnv(config, root, base = {}, { service = SERVICE, localVoiceStudio = true } = {}) {
  const compose = config.services?.[service]?.environment;
  if (!compose) throw new Error(`docker compose config has no ${service} environment`);
  const env = {
    PATH: base.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: base.HOME ?? '',
    LANG: base.LANG ?? 'en_US.UTF-8',
  };
  for (const [key, value] of Object.entries(compose))
    if (value !== null && value !== undefined) env[key] = String(value);

  // Only an address that names a compose service exists solely inside Docker and moves to
  // its published loopback port. A hosted Postgres or a cloud object store is reached from
  // the host exactly as from a container, so it is kept.
  const inDocker = host => Boolean(config.services?.[host]);
  const temporalHost = (env.TEMPORAL_ADDRESS ?? 'temporal:7233').split(':')[0];
  if (inDocker(temporalHost))
    env.TEMPORAL_ADDRESS = `127.0.0.1:${publishedPort(config, temporalHost, 7233, 7233)}`;
  for (const [key, target, fallback] of [['S3_ENDPOINT', 9000, 9000], ['LANGFUSE_HOST', 3000, 3100]]) {
    const host = env[key] ? new URL(env[key]).hostname : null;
    if (host && inDocker(host))
      env[key] = `http://127.0.0.1:${publishedPort(config, host, target, fallback)}`;
  }

  if (env.LOC_DATABASE_URL) {
    const url = new URL(env.LOC_DATABASE_URL);
    if (inDocker(url.hostname)) {
      const service = url.hostname;
      url.hostname = '127.0.0.1';
      url.port = publishedPort(config, service, 5432, 5433);
      env.LOC_DATABASE_URL = url.toString();
    }
  }

  // VoiceStudio itself: straight to loopback, which plain http may use only if allow-listed.
  if (localVoiceStudio) {
    const port = env.VOICESTUDIO_URL ? new URL(env.VOICESTUDIO_URL).port || '3900' : '3900';
    env.VOICESTUDIO_URL = `http://127.0.0.1:${port}`;
    const allowed = (env.VOICESTUDIO_ALLOW_PRIVATE_HTTP_CIDRS ?? '').split(',').filter(Boolean);
    if (!allowed.includes('127.0.0.1/32')) allowed.push('127.0.0.1/32');
    env.VOICESTUDIO_ALLOW_PRIVATE_HTTP_CIDRS = allowed.join(',');
  }

  // The container sees the fonts at /assets/fonts; on the host they are in the checkout.
  if (env.CAPTION_FONT_PATH)
    env.CAPTION_FONT_PATH = join(root, 'assets/fonts', basename(env.CAPTION_FONT_PATH));

  if (localVoiceStudio) env.VOICE_QUEUES_ON_HOST = 'true';
  env.PYTHONUNBUFFERED = '1';
  return env;
}
