/**
 * The addlivetag client against a real local HTTP server: the key travels only in the
 * `X-API-Key` header, errors carry addlivetag's own words and status, and the key never
 * appears in an error message or the URL.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AddLiveTagClient, AddLiveTagError } from '../../src/products/addlivetag.client';

const KEY = 'alt-test-key-0123456789abcdef';
const MARKET = readFileSync(resolve(__dirname, '../fixtures/products/market-may-xay-an-dam.json'), 'utf8');
const PRODUCT = readFileSync(resolve(__dirname, '../fixtures/products/product-data-24711088926.json'), 'utf8');

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
}

let server: Server;
let base: string;
let seen: Seen[];
let reply: (url: URL) => { status: number; body: string; delayMs?: number };

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    const r = reply(new URL(req.url ?? '/', 'http://x'));
    setTimeout(() => {
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(r.body);
    }, r.delayMs ?? 0);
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
  reply = () => ({ status: 200, body: MARKET });
});

const client = (timeoutMs = 2000) => new AddLiveTagClient(KEY, { baseUrl: base, timeoutMs });

describe('market', () => {
  it('sends the key only as X-API-Key, never in the URL', async () => {
    const out = await client().market({ q: 'máy xay ăn dặm', sort: 'sold_30d', limit: 100 });
    expect(out.products.length).toBe(20);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers['x-api-key']).toBe(KEY);
    expect(seen[0]!.url).not.toContain(KEY);
    const url = new URL(seen[0]!.url, 'http://x');
    expect(url.pathname).toBe('/search/market.php');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'máy xay ăn dặm', sort: 'sold_30d', limit: '100' });
  });

  it('reports addlivetag error and reason verbatim with its status', async () => {
    reply = () => ({ status: 429, body: JSON.stringify({ status: 'error', error: 'Rate limit exceeded', reason: 'daily quota' }) });
    const err = await client()
      .market({ q: 'x', sort: 'sold_30d', limit: 100 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AddLiveTagError);
    expect((err as AddLiveTagError).status).toBe(429);
    expect((err as AddLiveTagError).message).toBe('Rate limit exceeded (daily quota)');
  });

  it('treats a 200 whose status is not success as an error', async () => {
    reply = () => ({ status: 200, body: JSON.stringify({ status: 'error', error: 'q is required' }) });
    const err = (await client()
      .market({ q: 'x', sort: 'sold_30d', limit: 100 })
      .catch((e: unknown) => e)) as AddLiveTagError;
    expect(err).toBeInstanceOf(AddLiveTagError);
    expect(err.status).toBe(502);
    expect(err.message).toBe('q is required');
  });

  it('never repeats the key, even when addlivetag echoes it', async () => {
    reply = () => ({ status: 401, body: JSON.stringify({ status: 'error', error: `invalid key ${KEY}` }) });
    const err = (await client()
      .market({ q: 'x', sort: 'sold_30d', limit: 100 })
      .catch((e: unknown) => e)) as AddLiveTagError;
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('[REDACTED]');
  });

  it('says so when the answer is not JSON', async () => {
    reply = () => ({ status: 502, body: '<html>bad gateway</html>' });
    const err = (await client()
      .market({ q: 'x', sort: 'sold_30d', limit: 100 })
      .catch((e: unknown) => e)) as AddLiveTagError;
    expect(err.status).toBe(502);
    expect(err.message).toMatch(/not JSON/);
  });

  it('gives up after the timeout', async () => {
    reply = () => ({ status: 200, body: MARKET, delayMs: 500 });
    const err = (await client(100)
      .market({ q: 'x', sort: 'sold_30d', limit: 100 })
      .catch((e: unknown) => e)) as AddLiveTagError;
    expect(err).toBeInstanceOf(AddLiveTagError);
    expect(err.status).toBe(504);
  });
});

describe('productData', () => {
  it('returns productInfo for an item id', async () => {
    reply = () => ({ status: 200, body: PRODUCT });
    const info = await client().productData('24711088926');
    expect(info.productName).toMatch(/^Máy Hút Bụi Mini/);
    expect(new URL(seen[0]!.url, 'http://x').pathname).toBe('/product-data/product-data.php');
    expect(new URL(seen[0]!.url, 'http://x').searchParams.get('item_id')).toBe('24711088926');
  });

  it('reports `message` verbatim for this endpoint', async () => {
    reply = () => ({ status: 404, body: JSON.stringify({ status: 'error', message: 'Product not found' }) });
    const err = (await client()
      .productData('1')
      .catch((e: unknown) => e)) as AddLiveTagError;
    expect(err.status).toBe(404);
    expect(err.message).toBe('Product not found');
  });
});

it('refuses to call without a key', async () => {
  await expect(new AddLiveTagClient(undefined, { baseUrl: base }).productData('1')).rejects.toMatchObject({
    status: 503,
  });
  expect(seen).toHaveLength(0);
});
