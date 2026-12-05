// Parsing and reporting for scripts/muse2api-import-cookies.mjs. Nothing here returns or
// prints a cookie value: callers only ever show cookie names, and a name is only accepted
// if it is a valid cookie name (so a mis-parsed file cannot smuggle a value into one).
import { publishedPort } from './host-voice-env.mjs';

/** The cookies muse2api needs for a session (`SESSION_COOKIES` in its upstream/muse.py). */
export const SESSION_COOKIES = ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'];

const SERVICE = 'muse2api';
const PORT = 18610;
// RFC 6265 cookie-name (an RFC 7230 token).
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNRECOGNISED = 'unrecognised cookie format (expected a JSON export, a cookies.txt file or "name=value; ...")';

/** `muse.ai` or a subdomain of it; `notmuse.ai` and `muse.ai.example` are not. */
export function isMuseDomain(domain) {
  const host = String(domain ?? '').trim().toLowerCase().replace(/^\./, '');
  return host === 'muse.ai' || host.endsWith('.muse.ai');
}

/** Unix seconds, or undefined for a session cookie. Some exporters write milliseconds. */
function expirySeconds(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n > 1e11 ? n / 1000 : n);
}

/**
 * Builds the result from candidate cookies `{name, value, path, expires}` that are already
 * muse.ai's. A browser jar can hold one name twice (a stale host-only cookie beside a fresh
 * domain one, or a second path); muse2api sets every cookie on `.muse.ai` path `/`, so one
 * must win: path `/` first, then the latest expiry (a session cookie counts as latest).
 */
function collect(candidates, dropped) {
  const rank = c => [c.path === undefined || c.path === '/' ? 1 : 0, c.expires ?? Infinity];
  const better = (a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    return ra[0] !== rb[0] ? ra[0] > rb[0] : ra[1] > rb[1];
  };
  const chosen = new Map();
  const duplicates = new Set();
  for (const c of candidates) {
    if (!COOKIE_NAME.test(c.name)) throw new Error(UNRECOGNISED);
    if (!c.value) continue;
    const held = chosen.get(c.name);
    if (held && held.value !== c.value) duplicates.add(c.name);
    if (!held || better(c, held)) chosen.set(c.name, c);
  }
  const out = { cookies: {}, expires: {}, dropped, duplicates: [...duplicates].sort() };
  for (const [name, c] of chosen) {
    out.cookies[name] = c.value;
    if (c.expires !== undefined) out.expires[name] = c.expires;
  }
  return out;
}

function fromJson(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : null;
  if (!list) throw new Error('the JSON is not a cookie export (expected a list of cookies, or {"cookies": [...]})');
  const candidates = [];
  let dropped = 0;
  for (const c of list) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string')
      throw new Error('the JSON is not a cookie export (a cookie needs "name" and "value")');
    if (!isMuseDomain(c.domain)) {
      dropped += 1;
      continue;
    }
    // Cookie-Editor and EditThisCookie write `expirationDate`, Playwright `expires` (-1 for a
    // session cookie).
    candidates.push({ name: c.name, value: c.value, path: c.path, expires: expirySeconds(c.expirationDate ?? c.expires) });
  }
  return collect(candidates, dropped);
}

function fromNetscape(text) {
  // cookies.txt: domain, include-subdomains, path, secure, expiry, name, value, tab-separated.
  // `#HttpOnly_` prefixes an HttpOnly cookie's domain; other `#` lines are comments.
  const candidates = [];
  let dropped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.startsWith('#HttpOnly_') ? raw.slice('#HttpOnly_'.length) : raw;
    if (!line.trim() || line.startsWith('#')) continue;
    const fields = line.split('\t');
    if (fields.length !== 7) throw new Error(UNRECOGNISED);
    const [domain, , path, , expires, name, value] = fields;
    if (!isMuseDomain(domain)) {
      dropped += 1;
      continue;
    }
    candidates.push({ name, value, path, expires: expirySeconds(expires) });
  }
  return collect(candidates, dropped);
}

function fromHeader(text) {
  // One `Cookie:` header copied from the browser's network panel on muse.ai: it carries no
  // domain, so every cookie in it is taken as muse.ai's. A header is one line; anything else
  // (a pasted request with other headers) is refused rather than guessed at.
  if (/[\r\n\t]/.test(text)) throw new Error(UNRECOGNISED);
  const candidates = [];
  for (const part of text.replace(/^\s*cookie\s*:/i, '').split(';')) {
    if (!part.trim()) continue;
    const at = part.indexOf('=');
    if (at < 0) throw new Error(UNRECOGNISED);
    candidates.push({ name: part.slice(0, at).trim(), value: part.slice(at + 1).trim() });
  }
  return collect(candidates, 0);
}

/**
 * The muse.ai cookies of an export: `{cookies: {name: value}, expires: {name: unixSeconds},
 * dropped: <cookies of other sites>, duplicates: [names seen with two values]}`. Accepts the
 * JSON a cookie extension exports (a list, or Playwright's `{"cookies": [...]}`), a Netscape
 * cookies.txt, or a single `name=value; ...` header line.
 */
export function parseCookieExport(text) {
  const trimmed = String(text).trim();
  if (!trimmed) throw new Error('the cookie file is empty');
  let parsed;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      parsed = fromJson(JSON.parse(trimmed));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('the cookie file is not valid JSON');
      throw error;
    }
  } else if (trimmed.includes('\t') || trimmed.startsWith('#')) {
    parsed = fromNetscape(trimmed);
  } else {
    parsed = fromHeader(trimmed);
  }
  if (Object.keys(parsed.cookies).length === 0)
    throw new Error('the export has no muse.ai cookies; export them while signed in on muse.ai');
  return parsed;
}

export function missingSessionCookies(cookies) {
  return SESSION_COOKIES.filter(name => !cookies[name]);
}

/**
 * Where muse2api is and the key that manages its accounts. `env` wins; `config` (the parsed
 * `docker compose --profile outfit config --format json`) fills what it lacks. The admin key
 * falls back to the API key, as muse2api itself does.
 */
export function adminTarget(env, config = {}) {
  const compose = config.services?.[SERVICE]?.environment ?? {};
  const pick = name => env[name] || compose[name] || '';
  const key = pick('MUSE2API_ADMIN_KEY') || pick('MUSE2API_API_KEY');
  const baseUrl = (env.MUSE2API_BASE_URL || `http://127.0.0.1:${publishedPort(config, SERVICE, PORT, PORT)}`)
    .replace(/\/+$/, '');
  return { key, baseUrl };
}

/**
 * One line for a failed answer: the status and muse2api's own message. Every secret of 8
 * characters or more is masked (a shorter one such as `1` would mask ordinary words).
 */
export function describeError(status, bodyText, secrets = []) {
  let message = '';
  try {
    const body = JSON.parse(bodyText);
    message = String(body?.error?.message ?? (typeof body?.detail === 'string' ? body.detail : ''));
  } catch {
    // Not muse2api's JSON (a proxy page, an empty body): the status alone.
  }
  for (const secret of secrets) if (secret && secret.length >= 8) message = message.split(secret).join('***');
  message = message.slice(0, 300);
  return message ? `HTTP ${status}: ${message}` : `HTTP ${status}`;
}
