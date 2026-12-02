import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  symlink,
  rm,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  composeArgs,
  validateIdentity,
  projectPath,
  boundaryProbe,
  matches,
  acquireLock,
  launchResponse,
  openSplit,
  splitScript,
} from '../review-studio.mjs';

test('numeric identities, argv launch and path escape rejection', async () => {
  assert.doesNotThrow(() => validateIdentity('7001', '1'));
  for (const pair of [
    ['$(touch x)', '1'],
    ['7001', '../1'],
    ['7001', '01'],
    ['７', '1'],
  ])
    assert.throws(() => validateIdentity(...pair));
  const args = composeArgs('7001', '1');
  assert.equal(args[0], 'compose');
  assert.equal(args.at(-1), '1');
  assert.ok(!args.includes('sh'));
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'review-launcher-test-')),
  );
  try {
    await mkdir(join(root, '7001', 'g1'), { recursive: true });
    assert.equal(
      await projectPath(root, '7001', '1'),
      join(root, '7001', 'g1'),
    );
    await symlink(tmpdir(), join(root, '7001', 'g2'));
    await assert.rejects(projectPath(root, '7001', '2'), /Symlink/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unsafe Studio server fails closed before real project is mounted', async () => {
  await assert.rejects(
    boundaryProbe(
      'http://localhost',
      async () => new Response('[]', { status: 200 }),
    ),
    /gate is open/,
  );
  const headers = [];
  await boundaryProbe('http://localhost', async (_, options) => {
    headers.push(options.headers);
    return new Response('', { status: 403 });
  });
  assert.deepEqual(headers, [
    { Host: 'evil.invalid' },
    { Origin: 'https://evil.invalid' },
  ]);
});

test('stop/reuse requires recorded PID, deterministic port and exact command match', async () => {
  const record = {
    pid: 1234,
    port: 3002,
    command: 'node pinned-cli preview /data/project',
  };
  assert.equal(await matches(record, async () => record.command), true);
  assert.equal(await matches(record, async () => 'user process'), false);
  assert.equal(
    await matches({ ...record, port: 3003 }, async () => record.command),
    false,
  );
  assert.equal(
    await matches(record, async () => {
      throw new Error('gone');
    }),
    false,
  );
});

test('stale launcher lock recovers without stopping a reused PID', async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'review-lock-test-')),
  );
  const path = join(root, 'launcher.lock');
  try {
    await writeFile(
      path,
      JSON.stringify({ pid: 4321, port: 3002, command: 'old launcher' }),
    );
    await assert.rejects(
      acquireLock(path, async () => 'old launcher'),
      /still running/,
    );
    const lock = await acquireLock(path, async () => 'unrelated reused PID');
    await lock.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('malformed launch response never echoes its pipe contents', () => {
  assert.throws(() => launchResponse('not-json-sensitive-pipe', '7001', '1'),
    error => error.message === 'Invalid bridge launch response');
  assert.throws(() => launchResponse('null', '7001', '1'), /Invalid bridge launch response/);
});

test('the two pages open as stacked Chrome windows, the URLs passed as argv only', async () => {
  const calls = [];
  const urls = ['http://127.0.0.1:3002', 'http://127.0.0.1:3310/#grant'];
  await openSplit(urls, async (cmd, args) => {
    calls.push([cmd, args]);
    return { stdout: '-570 -1440 2870 0\n' };
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([cmd]) => cmd === 'osascript'));
  const split = calls[1][1];
  assert.deepEqual(split.slice(-2), urls);
  assert.ok(!splitScript([0, 38, 1679, 1084]).includes('127.0.0.1'), 'the script must not embed a URL');
});

test('when Chrome cannot be driven the pages open the plain way', async () => {
  const calls = [];
  const urls = ['http://127.0.0.1:3002', 'http://127.0.0.1:3310/#grant'];
  await openSplit(urls, async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'osascript') throw new Error('not allowed');
  });
  assert.deepEqual(calls.map(([cmd]) => cmd), ['osascript', 'open']);
  assert.deepEqual(calls[1][1], urls);
});

test('an unreadable screen area falls back to the plain open', async () => {
  const calls = [];
  await openSplit(['a', 'b'], async (cmd) => {
    calls.push(cmd);
    return { stdout: 'garbage' };
  });
  assert.deepEqual(calls, ['osascript', 'open']);
});
