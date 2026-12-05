#!/usr/bin/env python
"""Spike: does Douyin's video DETAIL API carry a product anchor (shop link)?

Calls `aweme/v1/web/aweme/detail/` (Douyin_Spider `get_work_info`) for each
aweme id, a few seconds apart, saves the raw JSON, and prints every key whose
name looks commerce-related with whether it is non-empty. Also saves the
cover (first url) and the smallest play URL for frame grabs.

What this proves:   whether the web detail response names the product the
                    video sells (anchor / ecom goods / promotion fields).
What it does NOT:   what the app API returns (it carries more commerce data).

The cookie is read from Redis `douyin:cookie:current` (REDIS_URL) or
~/douyin-cookie.txt; it is never printed.

Run (product-match venv has requests + the spider's deps):
    services/product-match/.venv/bin/python scripts/spike-douyin-detail.py \
        --testset data/spikes/reverse-shopee/testset-draft.json
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPIDER = ROOT / "src" / "Douyin_Spider"
COMMERCE = ("ecom", "anchor", "commerce", "goods", "product", "promotion",
            "shop", "cart", "mix_info", "entertainment_product", "item_link")


def cookie():
    path = Path.home() / "douyin-cookie.txt"
    if path.is_file() and path.read_text().strip():
        return path.read_text().strip()
    url = os.getenv("REDIS_URL")
    if url:
        import redis
        v = redis.Redis.from_url(url).get("douyin:cookie:current")
        if v:
            return v.decode()
    sys.exit("no Douyin cookie (~/douyin-cookie.txt or Redis)")


def walk(obj, path=""):
    """Yields (path, value) for every key that looks commerce-related."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            p = f"{path}.{k}" if path else k
            if any(c in k.lower() for c in COMMERCE):
                yield p, v
            yield from walk(v, p)
    elif isinstance(obj, list):
        for i, v in enumerate(obj[:5]):
            yield from walk(v, f"{path}[{i}]")


def filled(v):
    return v not in (None, "", [], {}, 0, False)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--testset", required=True)
    ap.add_argument("--out", default=str(ROOT / "data/spikes/reverse-shopee/detail"))
    ap.add_argument("--pause", type=float, default=5.0)
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    ids = [t["aweme_id"] for t in json.loads(Path(args.testset).read_text())]

    sys.path.append(str(SPIDER))
    os.chdir(SPIDER)
    import dy_apis.douyin_api as api
    from builder.auth import DouyinAuth
    auth = DouyinAuth.open(cookie(), login_type="cookie", bootstrap_creator=False)

    for n, aid in enumerate(ids):
        dest = out / f"{aid}.json"
        if dest.exists():
            res = json.loads(dest.read_text())
        else:
            if n:
                time.sleep(args.pause)
            t0 = time.monotonic()
            try:
                res = api.DouyinAPI.get_work_info(
                    auth, f"https://www.douyin.com/video/{aid}")
            except Exception as exc:  # noqa: BLE001 - message may carry a signed URL
                print(f"{aid}: FAILED {type(exc).__name__}")
                continue
            res["_latency_ms"] = round((time.monotonic() - t0) * 1000)
            dest.write_text(json.dumps(res, ensure_ascii=False, indent=1))
        det = res.get("aweme_detail") or {}
        print(f"\n=== {aid} status={res.get('status_code')} "
              f"latency={res.get('_latency_ms')}ms detail={'yes' if det else 'NO'}")
        print(f"  desc: {(det.get('desc') or '')[:80]}")
        seen = set()
        for p, v in walk(det):
            key = p.split("[")[0] if "[" in p else p
            if key in seen:
                continue
            seen.add(key)
            show = json.dumps(v, ensure_ascii=False)[:160] if filled(v) else "<empty>"
            print(f"  {p}: {show}")


if __name__ == "__main__":
    main()
