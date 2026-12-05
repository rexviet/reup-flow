#!/usr/bin/env python
"""Spike: can addlivetag's Shopee data pick products that are likely to win?

Calls, for each keyword, `search/market.php` (niche size, concentration,
blue-ocean score, and products sorted by recent sales), then
`product-data/product-data.php` for any --item ids, and optionally
`tiktok/find-by-shopee.php`. Raw responses go to data/spikes/addlivetag/.

What this proves:   the key works, the fields the docs promise are filled
                    in for real niches, and whether sold30d / growth /
                    commission are dense enough to rank on.
What it does NOT:   that the numbers match Shopee (the docs say the data is
                    their crawl only and sales are underestimated).

The key is read from $ADD_LIVE_TAG_API_KEY or the repo's .env and is sent
only as the X-API-Key header; it is never printed.

Run:
    python3 scripts/spike-addlivetag-market.py \
        --q "máy xay ăn dặm" --q "máy hút bụi mini" --item 26293993569 --tiktok
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://data.addlivetag.com"
ROOT = Path(__file__).resolve().parent.parent


def api_key():
    key = os.getenv("ADD_LIVE_TAG_API_KEY", "").strip()
    if not key and (ROOT / ".env").is_file():
        for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
            if line.startswith("ADD_LIVE_TAG_API_KEY="):
                key = line.split("=", 1)[1].strip().strip("'\"")
    if not key:
        sys.exit("ADD_LIVE_TAG_API_KEY is not set (env or .env)")
    return key


def call(path, params, key):
    url = f"{BASE}{path}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={
        "X-API-Key": key, "User-Agent": "reup-flow-spike/1.0"})
    started = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            status, body = resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        status, body = exc.code, exc.read()
    ms = (time.monotonic() - started) * 1000
    try:
        data = json.loads(body)
    except ValueError:
        data = {"raw": body[:500].decode("utf-8", "replace")}
    return status, data, ms


def save(out, name, data):
    path = out / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1),
                    encoding="utf-8")
    return path


def show_market(q, status, data, ms, path):
    print(f"\n=== market {q!r}: HTTP {status} {ms:.0f}ms -> {path.name}")
    if data.get("status") != "success":
        print(f"  error: {data.get('error') or data.get('message')} "
              f"({data.get('reason')})")
        return
    m, l30 = data.get("market") or {}, data.get("last30Days") or {}
    print(f"  products={m.get('totalProducts')} shops={m.get('totalShops')} "
          f"sellThrough={m.get('sellThroughRate')} hhi={m.get('hhi')} "
          f"blueOcean={m.get('blueOceanScore')}")
    print(f"  price avg={m.get('avgPrice')} commission avg="
          f"{m.get('avgCommissionRate')} max={m.get('maxCommissionRate')}")
    print(f"  last30d sold={l30.get('totalSold')} "
          f"coverage={l30.get('coverage')}")
    products = data.get("products") or []
    filled = {f: sum(p.get(f) is not None for p in products)
              for f in ("sold30d", "growth", "commissionRate", "rating",
                        "daysTracked")}
    print(f"  {len(products)} products; non-null counts: {filled}")
    for n, p in enumerate(products[:10], 1):
        print(f"  {n:>2}. sold30d={str(p.get('sold30d')):>6} "
              f"growth={str(p.get('growth')):>7} "
              f"comm={str(p.get('commissionRate')):>5} "
              f"price={str(p.get('price')):>8} days={p.get('daysTracked')}"
              f"\n      {(p.get('productName') or '')[:90]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--q", action="append", default=[],
                    help="niche keyword for market.php (repeatable)")
    ap.add_argument("--item", action="append", default=[],
                    help="Shopee item id for product-data.php (repeatable)")
    ap.add_argument("--tiktok", action="store_true",
                    help="also call tiktok/find-by-shopee.php for each item")
    ap.add_argument("--sort", default="sold_30d")
    ap.add_argument("--limit", type=int, default=20)
    ap.add_argument("--out", default=str(ROOT / "data/spikes/addlivetag"))
    args = ap.parse_args()
    if not args.q and not args.item:
        sys.exit("pass at least one --q or --item")

    key = api_key()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    for q in args.q:
        status, data, ms = call("/search/market.php", {
            "q": q, "sort": args.sort, "limit": args.limit}, key)
        show_market(q, status, data, ms,
                    save(out, "market-" + q.replace(" ", "_"), data))

    for item in args.item:
        status, data, ms = call("/product-data/product-data.php",
                                {"item_id": item}, key)
        path = save(out, f"product-{item}", data)
        info = data.get("productInfo") or {}
        print(f"\n=== product {item}: HTTP {status} {ms:.0f}ms -> {path.name}")
        if data.get("status") != "success":
            print(f"  error: {data.get('message')}")
        else:
            for f in ("productName", "catPath", "price", "sales", "rating",
                      "commission", "isXtra", "imageUrl", "dataSource"):
                print(f"  {f}: {info.get(f)}")
        if args.tiktok:
            status, data, ms = call("/tiktok/find-by-shopee.php",
                                    {"item_id": item, "limit": 5}, key)
            path = save(out, f"tiktok-{item}", data)
            print(f"  tiktok: HTTP {status} {ms:.0f}ms -> {path.name}")
            if data.get("status") != "success":
                print(f"  error: {data.get('message') or data.get('error')}")
            for m in data.get("matches") or []:
                print(f"   - {m.get('matchConfidence')} "
                      f"{m.get('matchScore')} {m.get('price')} "
                      f"{(m.get('productName') or '')[:70]}")


if __name__ == "__main__":
    main()
