#!/usr/bin/env node
// Imports a muse.ai login into the muse2api gateway (`docker compose up -d muse2api`).
//
//   node scripts/muse2api-import-cookies.mjs <cookie-file> [--label <label>] [--email <email>]
//   node scripts/muse2api-import-cookies.mjs <cookie-file> --replace <account-id>
//
// <cookie-file> is what a cookie extension exports on muse.ai (Cookie-Editor's or
// EditThisCookie's JSON, Playwright's {"cookies": [...]}, or a Netscape cookies.txt), or a
// one-line `name=value; ...` Cookie header. Only muse.ai's cookies are sent. Keep the file outside the repository and delete
// it afterwards: it is a live login.
//
// --replace refreshes the cookies of an existing account (an expired session) instead of
// adding one; the account id is printed by the first import.
//
// The admin key is read from MUSE2API_ADMIN_KEY (or MUSE2API_API_KEY) in the environment,
// else from the muse2api service in `docker compose config`, which reads .env. It is never
// taken from the command line. MUSE2API_BASE_URL overrides the address (default: the
// service's published loopback port). No cookie value is ever printed, not even masked.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
  adminTarget,
  describeError,
  missingSessionCookies,
  parseCookieExport,
} from './lib/muse2api-cookies.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: node scripts/muse2api-import-cookies.mjs <cookie-file> [--label <label>] [--email <email>] [--replace <account-id>]';

async function composeConfig() {
  try {
    const { stdout } = await exec('docker', ['compose', '--profile', 'outfit', 'config', '--format', 'json'], {
      cwd: ROOT,
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    // The error text could quote the resolved config, which holds every secret in .env.
    throw new Error('could not read `docker compose config`; set MUSE2API_ADMIN_KEY and MUSE2API_BASE_URL instead');
  }
}

async function main(argv, env) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { label: { type: 'string' }, email: { type: 'string' }, replace: { type: 'string' } },
  });
  if (positionals.length !== 1) throw new Error(USAGE);

  const parsed = parseCookieExport(await readFile(positionals[0], 'utf8'));
  const needsCompose = !(env.MUSE2API_ADMIN_KEY || env.MUSE2API_API_KEY) || !env.MUSE2API_BASE_URL;
  const { key, baseUrl } = adminTarget(env, needsCompose ? await composeConfig() : {});
  if (!key) throw new Error('no muse2api key: set MUSE2API_API_KEY (and MUSE2API_ADMIN_KEY) in .env');

  const replacing = values.replace !== undefined;
  const body = { cookies: parsed.cookies, cookie_expires: parsed.expires };
  if (values.label !== undefined) body.label = values.label;
  if (values.email !== undefined) body.email = values.email;
  const url = replacing
    ? `${baseUrl}/admin/accounts/${encodeURIComponent(values.replace)}`
    : `${baseUrl}/admin/accounts`;

  let response;
  try {
    response = await fetch(url, {
      method: replacing ? 'PATCH' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`muse2api did not answer at ${baseUrl} (${error.cause?.code ?? error.name}); is it up? docker compose up -d muse2api`);
  }
  const text = await response.text();
  if (!response.ok) {
    const secrets = [key, ...Object.values(parsed.cookies)];
    throw new Error(`muse2api refused the import: ${describeError(response.status, text, secrets)}`);
  }

  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(`muse2api answered HTTP ${response.status} with something that is not JSON; was the import stored? check /admin/accounts`);
  }
  const account = answer.account ?? {};
  const missing = answer.missing_cookies ?? missingSessionCookies(parsed.cookies);
  const names = Object.keys(account.cookies ?? parsed.cookies).sort();
  const lines = [
    `${replacing ? 'refreshed' : 'imported'} account ${account.id}${account.label ? ` (${account.label})` : ''}: status ${account.status}, ${account.enabled === false ? 'disabled' : 'enabled'}`,
    `cookies stored (names only): ${names.join(', ')}`,
  ];
  if (parsed.duplicates.length)
    lines.push(`kept one of several values for: ${parsed.duplicates.join(', ')} (path / first, then the latest expiry)`);
  if (parsed.dropped) lines.push(`left out ${parsed.dropped} cookie(s) of other sites`);
  lines.push(missing.length
    ? `WARNING: missing session cookies: ${missing.join(', ')}. muse.ai will likely reject this login; export again while signed in.`
    : 'all session cookies present');
  if (!replacing) lines.push(`refresh it later with: --replace ${account.id}`);
  console.log(lines.join('\n'));
}

main(process.argv.slice(2), process.env).catch(error => {
  console.error(`muse2api-import-cookies: ${error.message}`);
  process.exit(1);
});
