import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  adminTarget,
  describeError,
  isMuseDomain,
  missingSessionCookies,
  parseCookieExport,
} from '../lib/muse2api-cookies.mjs';

const exec = promisify(execFile);
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../muse2api-import-cookies.mjs');

// Fake values, long enough that muse2api's mask (first 4 ... last 4) would show part of them.
const SESS = 'sess-VALUE-aaaaaaaaaaaaaaaa';
const GW = 'gw-VALUE-bbbbbbbbbbbbbbbbbbbb';
const VML = 'vml-VALUE-cccccccccccccccccc';
const DEVICE = 'device-VALUE-dddddddddddddd';
const OTHER = 'google-VALUE-eeeeeeeeeeeeee';
const ALL_VALUES = [SESS, GW, VML, DEVICE, OTHER];

const extensionExport = [
  { domain: '.muse.ai', name: 'hatch_sess', value: SESS, expirationDate: 1798000000.5, path: '/' },
  { domain: 'muse.ai', name: 'hatch_gw', value: GW, session: true },
  { domain: 'app.muse.ai', name: 'hatch_vml', value: VML, expirationDate: 1798000001000 },
  { domain: '.muse.ai', name: 'hatch_native_auth_device', value: DEVICE },
  { domain: '.google.com', name: 'NID', value: OTHER },
  { domain: 'notmuse.ai', name: 'evil', value: OTHER },
  { domain: 'muse.ai.example.com', name: 'evil2', value: OTHER },
];

test('a cookie extension export keeps only muse.ai and its subdomains, with expiry seconds', () => {
  const parsed = parseCookieExport(JSON.stringify(extensionExport));
  assert.deepEqual(parsed.cookies, {
    hatch_sess: SESS,
    hatch_gw: GW,
    hatch_vml: VML,
    hatch_native_auth_device: DEVICE,
  });
  assert.deepEqual(parsed.expires, { hatch_sess: 1798000000, hatch_vml: 1798000001 });
  assert.equal(parsed.dropped, 3);
});

test("Playwright's storage state is read too, and its -1 session expiry is not an expiry", () => {
  const parsed = parseCookieExport(JSON.stringify({
    cookies: [
      { name: 'hatch_sess', value: SESS, domain: '.muse.ai', expires: -1 },
      { name: 'hatch_gw', value: GW, domain: '.muse.ai', expires: 1798000002 },
      { name: 'x', value: OTHER, domain: 'example.com', expires: 1 },
    ],
    origins: [],
  }));
  assert.deepEqual(parsed.cookies, { hatch_sess: SESS, hatch_gw: GW });
  assert.deepEqual(parsed.expires, { hatch_gw: 1798000002 });
  assert.equal(parsed.dropped, 1);
});

test('a Cookie header is split on ";" at the first "=", with or without the "Cookie:" prefix', () => {
  for (const text of [
    `hatch_sess=${SESS}; hatch_gw=${GW}=; empty=;  hatch_vml=${VML}\n`,
    `Cookie: hatch_sess=${SESS}; hatch_gw=${GW}=; empty=; hatch_vml=${VML}`,
  ]) {
    const parsed = parseCookieExport(text);
    assert.deepEqual(parsed.cookies, { hatch_sess: SESS, hatch_gw: `${GW}=`, hatch_vml: VML });
    assert.deepEqual(parsed.expires, {});
    assert.equal(parsed.dropped, 0);
  }
});

test('one name with two values: path / wins, then the latest expiry, and the name is reported', () => {
  const parsed = parseCookieExport(JSON.stringify([
    { domain: 'muse.ai', name: 'hatch_sess', value: SESS, path: '/', expirationDate: 1798000000 },
    { domain: 'muse.ai', name: 'hatch_sess', value: SESS, path: '/' },
    { domain: '.muse.ai', name: 'hatch_gw', value: OTHER, path: '/', expirationDate: 1700000000 },
    { domain: 'app.muse.ai', name: 'hatch_gw', value: GW, path: '/', expirationDate: 1798000000 },
    { domain: '.muse.ai', name: 'hatch_vml', value: VML, path: '/' },
    { domain: '.muse.ai', name: 'hatch_vml', value: OTHER, path: '/studio', expirationDate: 1898000000 },
  ]));
  assert.deepEqual(parsed.cookies, { hatch_sess: SESS, hatch_gw: GW, hatch_vml: VML });
  assert.deepEqual(parsed.duplicates, ['hatch_gw', 'hatch_vml']);
  assert.deepEqual(parsed.expires, { hatch_gw: 1798000000 });
});

test('a Netscape cookies.txt is read field by field and filtered by domain', () => {
  const text = [
    '# Netscape HTTP Cookie File',
    '# https://curl.se/docs/http-cookies.html',
    `.google.com\tTRUE\t/\tTRUE\t1767225600\tSID\t${OTHER}`,
    `#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t1798000000\thatch_sess\t${SESS}==`,
    `muse.ai\tFALSE\t/\tTRUE\t0\thatch_gw\t${GW}`,
    `.muse.ai\tTRUE\t/\tFALSE\t1798000000123\thatch_vml\t${VML}`,
    '',
  ].join('\n');
  const parsed = parseCookieExport(text);
  assert.deepEqual(parsed.cookies, { hatch_sess: `${SESS}==`, hatch_gw: GW, hatch_vml: VML });
  // Milliseconds are turned into seconds; 0 is a session cookie.
  assert.deepEqual(parsed.expires, { hatch_sess: 1798000000, hatch_vml: 1798000000 });
  assert.equal(parsed.dropped, 1);
});

test('a pasted request or a broken cookies.txt is refused, never read as a cookie name', () => {
  const cases = [
    `GET / HTTP/1.1\nAuthorization: Bearer ${OTHER}\nCookie: hatch_sess=${SESS}`,
    `Cookie: hatch_sess=${SESS}\nhatch_gw=${GW}`,
    `.muse.ai\tTRUE\t/\thatch_sess=${SESS}`,
    `bad name=${SESS}`,
    `b@d=${SESS}`,
  ];
  for (const text of cases) {
    assert.throws(() => parseCookieExport(text), error => {
      assert.match(error.message, /unrecognised cookie format/);
      assert.ok(!error.message.includes(SESS) && !error.message.includes(OTHER));
      return true;
    }, JSON.stringify(text));
  }
});

test('unusable files are refused with a reason, never echoing their content', () => {
  const cases = [
    ['', /empty/],
    ['[{"name": "a"', /not valid JSON/],
    ['{"hatch_sess": "x"}', /not a cookie export/],
    ['[{"domain": ".muse.ai", "name": "hatch_sess"}]', /needs "name" and "value"/],
    [JSON.stringify([{ domain: '.google.com', name: 'NID', value: OTHER }]), /no muse.ai cookies/],
    [`just-a-token-${SESS}`, /unrecognised cookie format/],
    [JSON.stringify([{ domain: '.muse.ai', name: `x\n${SESS}`, value: 'v' }]), /unrecognised cookie format/],
  ];
  for (const [text, reason] of cases) {
    assert.throws(() => parseCookieExport(text), error => {
      assert.match(error.message, reason);
      assert.ok(!error.message.includes(SESS) && !error.message.includes(OTHER));
      return true;
    });
  }
});

test('muse.ai domains', () => {
  for (const d of ['muse.ai', '.muse.ai', 'app.muse.ai', 'MUSE.AI']) assert.equal(isMuseDomain(d), true, d);
  for (const d of ['notmuse.ai', 'muse.ai.example.com', 'muse.aix', '', undefined])
    assert.equal(isMuseDomain(d), false, String(d));
});

test('missing session cookies are named in muse2api order', () => {
  assert.deepEqual(missingSessionCookies({ hatch_gw: GW }), ['hatch_sess', 'hatch_vml', 'hatch_native_auth_device']);
});

test('the admin key and address: environment first, then the compose service, admin before API key', () => {
  const config = {
    services: {
      muse2api: {
        environment: { MUSE2API_API_KEY: 'compose-api', MUSE2API_ADMIN_KEY: '' },
        ports: [{ target: 18610, published: '28610' }],
      },
    },
  };
  assert.deepEqual(adminTarget({}, config), { key: 'compose-api', baseUrl: 'http://127.0.0.1:28610' });
  config.services.muse2api.environment.MUSE2API_ADMIN_KEY = 'compose-admin';
  assert.equal(adminTarget({}, config).key, 'compose-admin');
  assert.deepEqual(
    adminTarget({ MUSE2API_ADMIN_KEY: 'env-admin', MUSE2API_BASE_URL: 'http://127.0.0.1:1/' }, config),
    { key: 'env-admin', baseUrl: 'http://127.0.0.1:1' },
  );
  assert.deepEqual(adminTarget({}, {}), { key: '', baseUrl: 'http://127.0.0.1:18610' });
});

test("error lines carry muse2api's message with secrets masked, or the status alone", () => {
  const body = JSON.stringify({ error: { message: `cookies.hatch_sess: bad ${SESS}`, code: 'invalid_request' } });
  assert.equal(describeError(400, body, [SESS]), 'HTTP 400: cookies.hatch_sess: bad ***');
  assert.equal(describeError(502, '<html>bad gateway</html>'), 'HTTP 502');
  // A short value would mask ordinary words; only secrets of 8+ characters are masked.
  assert.equal(describeError(400, JSON.stringify({ error: { message: 'true is not 1' } }), ['1', 'true']), 'HTTP 400: true is not 1');
  assert.equal(describeError(404, JSON.stringify({ detail: 'Not Found' })), 'HTTP 404: Not Found');
});

// ---- the script end to end, against an HTTP double that answers like muse2api's admin API ----

const ADMIN_KEY = 'admin-key-for-the-double-0123456789';
const mask = v => (v.length <= 8 ? '***' : `${v.slice(0, 4)}...${v.slice(-4)}`);

async function startDouble() {
  const requests = [];
  const accounts = new Map();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', d => (raw += d)).on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${ADMIN_KEY}`)
        return send(401, { error: { message: 'invalid admin key', type: 'authentication_error', code: 'invalid_api_key' } });
      const body = JSON.parse(raw);
      const view = acc => ({ ...acc, cookies: Object.fromEntries(Object.entries(acc.cookies).map(([k, v]) => [k, mask(v)])) });
      if (req.method === 'POST' && req.url === '/admin/accounts') {
        const acc = { id: `acc_${accounts.size + 1}`, label: body.label ?? '', status: 'active', enabled: true, cookies: body.cookies };
        accounts.set(acc.id, acc);
        const missing = ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'].filter(n => !body.cookies[n]);
        return send(200, { account: view(acc), missing_cookies: missing });
      }
      const match = /^\/admin\/accounts\/([^/]+)$/.exec(req.url);
      if (req.method === 'PATCH' && match) {
        const acc = accounts.get(decodeURIComponent(match[1]));
        if (!acc) return send(404, { error: { message: `account '${match[1]}' not found`, type: 'not_found_error', code: 'not_found' } });
        acc.cookies = body.cookies;
        return send(200, { account: view(acc) });
      }
      return send(404, { detail: 'Not Found' });
    });
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` };
}

async function run(args, env) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function assertNoSecretIn(output) {
  for (const value of [...ALL_VALUES, ADMIN_KEY]) {
    assert.ok(!output.includes(value), 'a secret was printed');
    // Not even the masked fragments muse2api returns.
    assert.ok(!output.includes(mask(value)), 'a masked cookie was printed');
  }
}

test('the script imports, then refreshes, sending only muse.ai cookies and printing no value', async t => {
  const double = await startDouble();
  const dir = await mkdtemp(join(tmpdir(), 'muse2api-cookies-'));
  t.after(async () => {
    double.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'cookies.json');
  await writeFile(file, JSON.stringify(extensionExport));
  const env = { MUSE2API_ADMIN_KEY: ADMIN_KEY, MUSE2API_BASE_URL: double.url };

  const first = await run([file, '--label', 'main'], env);
  assert.equal(first.code, 0, first.stderr);
  assertNoSecretIn(first.stdout + first.stderr);
  assert.match(first.stdout, /imported account acc_1 \(main\): status active, enabled/);
  assert.match(first.stdout, /names only\): hatch_gw, hatch_native_auth_device, hatch_sess, hatch_vml\n/);
  assert.match(first.stdout, /left out 3 cookie\(s\) of other sites/);
  assert.match(first.stdout, /all session cookies present/);
  assert.match(first.stdout, /--replace acc_1/);
  assert.deepEqual(double.requests[0], {
    method: 'POST',
    url: '/admin/accounts',
    auth: `Bearer ${ADMIN_KEY}`,
    body: {
      label: 'main',
      cookies: { hatch_sess: SESS, hatch_gw: GW, hatch_vml: VML, hatch_native_auth_device: DEVICE },
      cookie_expires: { hatch_sess: 1798000000, hatch_vml: 1798000001 },
    },
  });

  // A refreshed session with one session cookie missing: PATCH, and the gap is named.
  await writeFile(file, `hatch_sess=${SESS}; hatch_gw=${GW}; hatch_vml=${VML}`);
  const second = await run([file, '--replace', 'acc_1'], env);
  assert.equal(second.code, 0, second.stderr);
  assertNoSecretIn(second.stdout + second.stderr);
  assert.match(second.stdout, /refreshed account acc_1 \(main\)/);
  assert.match(second.stdout, /missing session cookies: hatch_native_auth_device/);
  assert.equal(double.requests[1].method, 'PATCH');
  assert.equal(double.requests[1].url, '/admin/accounts/acc_1');
  assert.deepEqual(Object.keys(double.requests[1].body), ['cookies', 'cookie_expires']);
});

test('the script fails loudly, with no secret, on a wrong key, an unknown account and no gateway', async t => {
  const double = await startDouble();
  const dir = await mkdtemp(join(tmpdir(), 'muse2api-cookies-'));
  t.after(async () => {
    double.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'cookies.json');
  await writeFile(file, JSON.stringify(extensionExport));

  const wrongKey = await run([file], { MUSE2API_ADMIN_KEY: 'wrong', MUSE2API_BASE_URL: double.url });
  assert.equal(wrongKey.code, 1);
  assert.match(wrongKey.stderr, /refused the import: HTTP 401: invalid admin key/);

  const unknown = await run([file, '--replace', 'acc_404'], { MUSE2API_ADMIN_KEY: ADMIN_KEY, MUSE2API_BASE_URL: double.url });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /HTTP 404: account 'acc_404' not found/);

  double.server.close();
  const down = await run([file], { MUSE2API_ADMIN_KEY: ADMIN_KEY, MUSE2API_BASE_URL: double.url });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /did not answer .* docker compose up -d muse2api/);

  const usage = await run([], { MUSE2API_ADMIN_KEY: ADMIN_KEY, MUSE2API_BASE_URL: double.url });
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /usage:/);

  for (const result of [wrongKey, unknown, down, usage]) assertNoSecretIn(result.stdout + result.stderr);
});
