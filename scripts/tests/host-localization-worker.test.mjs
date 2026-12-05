import assert from 'node:assert/strict';
import test from 'node:test';
import { workerEnv } from '../lib/host-worker-env.mjs';

const agents = {
  TEMPORAL_ADDRESS: 'temporal:7233',
  S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
  LOC_DATABASE_URL: 'postgresql://localization:pw@pooler.supabase.com:5432/reup',
  VOICESTUDIO_URL: 'http://192.168.1.8:3901',
  VOICESTUDIO_PIN: '4821',
  VOICESTUDIO_ALLOW_PRIVATE_HTTP_CIDRS: '192.168.1.0/24',
  CAPTION_FONT_PATH: '/assets/fonts/BeVietnamPro-SemiBold.ttf',
  OPENROUTER_API_KEY: 'sk-test',
};
const config = voiceOnHost => ({
  services: {
    'worker-agents': { environment: { ...agents, VOICE_QUEUES_ON_HOST: voiceOnHost } },
    'worker-media': {
      environment: {
        TEMPORAL_ADDRESS: 'temporal:7233',
        S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
        MEDIA_CONCURRENCY: '2',
        RENDER_CONCURRENCY: '1',
        CAPTION_FONT_PATH: '/assets/fonts/BeVietnamPro-SemiBold.ttf',
      },
    },
    temporal: { ports: [{ target: 7233, published: '7233' }] },
  },
});

test('the agents worker on the host calls a VoiceStudio in the LAN as configured', () => {
  const env = workerEnv('agents', config('false'), '/repo', { PATH: '/usr/bin' });
  assert.equal(env.VOICESTUDIO_URL, 'http://192.168.1.8:3901');
  assert.equal(env.VOICESTUDIO_PIN, '4821');
  assert.equal(env.VOICE_QUEUES_ON_HOST, 'false');
  assert.equal(env.TEMPORAL_ADDRESS, '127.0.0.1:7233');
  assert.equal(env.CAPTION_FONT_PATH, '/repo/assets/fonts/BeVietnamPro-SemiBold.ttf');
  assert.equal(env.OPENROUTER_API_KEY, 'sk-test');
  assert.equal(env.S3_ENDPOINT, 'https://acc.r2.cloudflarestorage.com');
});

test('with a voice worker on the host, the agents worker leaves the speech queues to it', () => {
  const env = workerEnv('agents', config('true'), '/repo');
  assert.equal(env.VOICE_QUEUES_ON_HOST, 'true');
});

test('the media worker takes the media container settings and the host Demucs', () => {
  const env = workerEnv('media', config('false'), '/repo');
  assert.equal(env.MEDIA_CONCURRENCY, '2');
  assert.equal(env.RENDER_CONCURRENCY, '1');
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.TEMPORAL_ADDRESS, '127.0.0.1:7233');
  assert.equal(env.CAPTION_FONT_PATH, '/repo/assets/fonts/BeVietnamPro-SemiBold.ttf');
  assert.equal(env.DEMUCS_BIN, '/repo/services/localization/.host-demucs/demucs-host');
});

test('an unknown role is refused', () => {
  assert.throws(() => workerEnv('voice', config('false'), '/repo'), /agents.*media/);
});
