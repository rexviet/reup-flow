import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extractShopeeItem, resolveShopeeLink, ShopeeLinkError } from '../../src/products/shopee-link';

describe('extractShopeeItem', () => {
  it.each([
    ['https://shopee.vn/May-xay-an-dam-Bear-BFM-045KN-i.299293784.26293993569', '299293784', '26293993569'],
    ['https://shopee.vn/May-xay-i.299293784.26293993569?sp_atk=abc&xptdk=def', '299293784', '26293993569'],
    ['https://shopee.vn/product/347048079/24711088926', '347048079', '24711088926'],
    ['https://www.shopee.vn/product/347048079/24711088926?gads=1', '347048079', '24711088926'],
    ['https://m.shopee.vn/product/347048079/24711088926/', '347048079', '24711088926'],
  ])('reads %s', (url, shopId, itemId) => {
    expect(extractShopeeItem(url)).toEqual({ shopId, itemId });
  });

  it.each([
    'https://evil.example/product/1/2',
    'https://shopee.vn.evil.example/product/1/2',
    'https://shopee.vn/search?keyword=may-xay',
    'not a url',
    'javascript:alert(1)',
  ])('refuses %s', (url) => {
    expect(extractShopeeItem(url)).toBeNull();
  });
});

describe('resolveShopeeLink', () => {
  let server: Server;
  let base: string;
  let hops: string[];
  let location: (path: string) => string | null;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hops.push(req.url ?? '');
      const to = location(req.url ?? '');
      if (to === null) {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      res.writeHead(302, { Location: to });
      res.end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  });
  beforeEach(() => {
    hops = [];
  });

  // The test server stands in for s.shopee.vn; only it is allowed to be followed.
  const opts = () => ({ isShortLinkHost: (host: string) => host === new URL(base).host, timeoutMs: 2000 });

  it('answers a full link without any request', async () => {
    location = () => null;
    await expect(resolveShopeeLink('https://shopee.vn/product/1/2', opts())).resolves.toEqual({
      shopId: '1',
      itemId: '2',
    });
    expect(hops).toEqual([]);
  });

  it('follows a short link to the product it names', async () => {
    location = () => 'https://shopee.vn/Bear-i.299293784.26293993569?utm=x';
    await expect(resolveShopeeLink(`${base}/abc`, opts())).resolves.toEqual({
      shopId: '299293784',
      itemId: '26293993569',
    });
    expect(hops).toEqual(['/abc']);
  });

  it('refuses a short link that redirects off Shopee', async () => {
    location = () => 'http://169.254.169.254/latest/meta-data';
    await expect(resolveShopeeLink(`${base}/abc`, opts())).rejects.toBeInstanceOf(ShopeeLinkError);
  });

  it('refuses a host that is neither a product link nor a short link, without a request', async () => {
    location = () => null;
    await expect(resolveShopeeLink('https://evil.example/abc', opts())).rejects.toBeInstanceOf(ShopeeLinkError);
    // The same server under a name that is not a short-link host: refused before any request.
    const other = base.replace('127.0.0.1', 'localhost');
    await expect(resolveShopeeLink(`${other}/abc`, opts())).rejects.toThrow(/not a Shopee product link/);
    expect(hops).toEqual([]);
  });

  it('stops after a bounded number of hops', async () => {
    location = (path) => `${base}${path}x`;
    await expect(resolveShopeeLink(`${base}/a`, opts())).rejects.toThrow(/too many redirects/);
    expect(hops.length).toBe(5);
  });
});
