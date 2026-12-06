/**
 * Cover download against a real local server: the Douyin Referer is sent, the 2 MB cap
 * holds whether or not the server declares a length, and anything that is not an image
 * from an allowed host comes back null instead of throwing.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchCover, isDouyinImageHost, MAX_COVER_BYTES } from '../../src/products/cover-fetch';

let server: Server;
let base: string;
let seen: IncomingMessage['headers'][];
let handler: (path: string, res: import('node:http').ServerResponse) => void;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
    handler(req.url ?? '/', res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  seen = [];
  handler = (_path, res) => {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(JPEG);
  };
});

const opts = { isAllowedHost: (h: string) => h === '127.0.0.1', timeoutMs: 2000 };

it('downloads an image with the Douyin Referer', async () => {
  await expect(fetchCover(`${base}/c.jpeg`, opts)).resolves.toEqual(JPEG);
  expect(seen[0]!.referer).toBe('https://www.douyin.com/');
});

it('refuses a declared length over the cap without reading it', async () => {
  handler = (_p, res) => {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(MAX_COVER_BYTES + 1) });
    res.end();
  };
  await expect(fetchCover(`${base}/big`, opts)).resolves.toBeNull();
});

it('stops reading an undeclared body once it passes the cap', async () => {
  handler = (_p, res) => {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    const chunk = Buffer.alloc(256 * 1024);
    let sent = 0;
    const push = () => {
      while (sent < MAX_COVER_BYTES + 512 * 1024) {
        sent += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', push);
      }
      res.end();
    };
    push();
  };
  await expect(fetchCover(`${base}/chunked`, opts)).resolves.toBeNull();
});

it('accepts exactly the cap', async () => {
  const body = Buffer.alloc(MAX_COVER_BYTES, 1);
  handler = (_p, res) => {
    res.writeHead(200, { 'Content-Type': 'image/webp' });
    res.end(body);
  };
  const got = await fetchCover(`${base}/exact`, opts);
  expect(got?.length).toBe(MAX_COVER_BYTES);
});

it('returns null for an error status, a redirect and a non-image', async () => {
  handler = (path, res) => {
    if (path === '/404') res.writeHead(404).end();
    else if (path === '/302') res.writeHead(302, { Location: '/c.jpeg' }).end();
    else if (path === '/c.jpeg') res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPEG);
    else res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>');
  };
  await expect(fetchCover(`${base}/404`, opts)).resolves.toBeNull();
  // Not followed, even to an image on an allowed host: a redirect is never trusted.
  await expect(fetchCover(`${base}/302`, opts)).resolves.toBeNull();
  await expect(fetchCover(`${base}/html`, opts)).resolves.toBeNull();
  expect(seen).toHaveLength(3);
});

it('returns null without a request for a host that is not allowed or a bad URL', async () => {
  await expect(fetchCover(`${base}/c.jpeg`, { ...opts, isAllowedHost: () => false })).resolves.toBeNull();
  await expect(fetchCover('not a url', opts)).resolves.toBeNull();
  await expect(fetchCover('file:///etc/passwd', opts)).resolves.toBeNull();
  expect(seen).toHaveLength(0);
});

it('returns null when the server does not answer in time', async () => {
  handler = () => undefined;
  await expect(fetchCover(`${base}/hang`, { ...opts, timeoutMs: 100 })).resolves.toBeNull();
});

describe('isDouyinImageHost', () => {
  it.each(['p3-pc-sign.douyinpic.com', 'p9-sign.douyinpic.com', 'p26-sign.byteimg.com'])('allows %s', (h) => {
    expect(isDouyinImageHost(h)).toBe(true);
  });
  it.each(['douyinpic.com.evil.example', 'evildouyinpic.com', '127.0.0.1', 'localhost', 'minio'])('refuses %s', (h) => {
    expect(isDouyinImageHost(h)).toBe(false);
  });
});
