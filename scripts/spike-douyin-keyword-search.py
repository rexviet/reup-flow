#!/usr/bin/env python
"""Spike: does Douyin keyword video search work with a signed-in cookie?

Uses cv-cat/Douyin_Spider's `DouyinAPI.search_video_work`
(`/aweme/v1/web/search/item/`, signed with a_bogus + msToken). Neither our
Douyin_TikTok_Download_API fork nor its upstream can search Douyin: upstream
says a guest gets `status_code 2483`. This answers whether a real cookie gets
results, before anything is built on top of it.

What this proves:   one cookie + one keyword returns a page (or several) of
                    videos, with the fields the Shopee -> Douyin idea needs
                    (aweme_id, duration, likes, cover, description).
What it does NOT:   how long the cookie survives, the rate limit, or whether
                    the results match a product. Those are later questions.

Setup (once):
    git clone --depth 1 https://github.com/cv-cat/Douyin_Spider <dir>
    uv venv -p 3.12 <venv>
    # blackboxprotobuf pins protobuf==3.10 while the project needs >=5.27;
    # its README says to install it without deps.
    grep -v '^blackboxprotobuf' <dir>/requirements.txt > /tmp/reqs.txt
    VIRTUAL_ENV=<venv> uv pip install -r /tmp/reqs.txt
    VIRTUAL_ENV=<venv> uv pip install --no-deps blackboxprotobuf

Cookie: copy the whole `Cookie` request header from a logged-in douyin.com
tab (DevTools > Network > any www.douyin.com request) into a file. The file is
read, never printed.

Run:
    <venv>/bin/python scripts/spike-douyin-keyword-search.py \
        --spider-dir <dir> --cookie-file ~/douyin-cookie.txt \
        --keyword 蓝牙耳机 --num 20 --duration 0-1
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

LOGGED_IN_KEYS = ("sessionid", "sessionid_ss", "sid_guard")
FINGERPRINT_KEYS = ("s_v_web_id",)


def read_cookie(path):
    if path:
        return Path(path).expanduser().read_text(encoding="utf-8").strip()
    return (os.getenv("DY_COOKIES") or "").strip()


def cookie_names(cookie):
    return {t.split("=", 1)[0].strip() for t in cookie.split(";") if "=" in t}


def summarise(item):
    info = item.get("aweme_info") or {}
    video = info.get("video") or {}
    stats = info.get("statistics") or {}
    cover = ((video.get("cover") or {}).get("url_list") or [""])[0]
    aweme_id = info.get("aweme_id", "")
    return {
        "aweme_id": aweme_id,
        "url": f"https://www.douyin.com/video/{aweme_id}" if aweme_id else "",
        "duration_s": round((video.get("duration") or 0) / 1000, 1),
        "likes": stats.get("digg_count"),
        "author": (info.get("author") or {}).get("nickname", ""),
        "desc": (info.get("desc") or "").replace("\n", " "),
        "cover": cover,
    }


def search_page(api_module, auth, *call_args):
    """One page of `search_video_work`, tolerating its page-2 KeyError.

    The library reads `guide_search_words` unconditionally, but Douyin sends
    it on the first page only, so every later page raises KeyError after a
    good response. Keep the raw response and rebuild the same return value.
    """
    real_get, seen = api_module.requests.get, {}

    def capture(*a, **k):
        seen["resp"] = real_get(*a, **k)
        return seen["resp"]

    api_module.requests.get = capture
    try:
        return api_module.DouyinAPI.search_video_work(auth, *call_args)
    except KeyError as exc:
        if exc.args != ("guide_search_words",) or "resp" not in seen:
            raise
        resp = seen["resp"]
        return resp.headers.get("X-Tt-Logid", ""), [], resp.json()
    finally:
        api_module.requests.get = real_get


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--spider-dir", default=os.getenv("DOUYIN_SPIDER_DIR"),
                    help="path to a cv-cat/Douyin_Spider clone")
    ap.add_argument("--cookie-file", help="file holding the Cookie header; "
                    "falls back to $DY_COOKIES")
    ap.add_argument("--keyword", required=True)
    ap.add_argument("--num", type=int, default=20, help="videos to collect")
    ap.add_argument("--sort", default="0",
                    help="0 relevance, 1 most liked, 2 newest")
    ap.add_argument("--publish-time", default="0",
                    help="0 any, 1 one day, 7 one week, 180 half a year")
    ap.add_argument("--duration", default="",
                    help="'' any, 0-1 under 1 min, 1-5, 5-10000")
    ap.add_argument("--out", default="data/spikes/douyin-search",
                    help="directory for the raw JSON of every page")
    args = ap.parse_args()

    if not args.spider_dir or not Path(args.spider_dir, "dy_apis").is_dir():
        sys.exit("--spider-dir must point at a Douyin_Spider clone")
    cookie = read_cookie(args.cookie_file)
    if not cookie:
        sys.exit("no cookie: pass --cookie-file or set DY_COOKIES")

    names = cookie_names(cookie)
    print(f"cookie: {len(names)} fields; "
          + ", ".join(f"{k}={'yes' if k in names else 'NO'}"
                      for k in LOGGED_IN_KEYS + FINGERPRINT_KEYS))
    if not names & set(LOGGED_IN_KEYS):
        print("warning: no sessionid field - this looks like a guest cookie, "
              "expect status_code 2483")
    if "s_v_web_id" not in names:
        sys.exit("cookie has no s_v_web_id; the search request needs it as "
                 "verifyFp. Copy the Cookie header from a douyin.com tab.")

    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    # The library reads relative files and `.env` from its own root.
    spider_dir = Path(args.spider_dir).resolve()
    sys.path.insert(0, str(spider_dir))
    os.chdir(spider_dir)
    # Order matters: builder.auth and dy_apis.douyin_api import each other,
    # and only this order resolves (it is the order main.py uses).
    import dy_apis.douyin_api as api_module  # noqa: E402
    from builder.auth import DouyinAuth  # noqa: E402

    auth = DouyinAuth.open(cookie, login_type="cookie",
                           bootstrap_creator=False)

    stamp = time.strftime("%Y%m%d-%H%M%S")
    offset, count, search_id = 0, 16, ""
    videos, page = [], 0
    while len(videos) < args.num:
        page += 1
        started = time.monotonic()
        try:
            search_id, guide, res = search_page(
                api_module, auth, args.keyword, str(offset), str(count), args.sort,
                args.publish_time, args.duration, "0", search_id)
        except Exception as exc:  # report what Douyin did, not a traceback
            print(f"page {page}: request failed: {type(exc).__name__}: {exc}")
            break
        elapsed = time.monotonic() - started
        raw_path = out_dir / f"{stamp}-page{page}.json"
        raw_path.write_text(json.dumps(res, ensure_ascii=False, indent=1),
                            encoding="utf-8")

        status = res.get("status_code")
        items = [i for i in (res.get("data") or []) if i.get("aweme_info")]
        print(f"page {page}: status_code={status} items={len(items)} "
              f"has_more={res.get('has_more')} {elapsed:.1f}s -> {raw_path}")
        if status not in (0, None) or not items:
            msg = res.get("status_msg") or (res.get("search_nil_info") or {})
            print(f"  stopped: {msg}")
            break
        if page == 1 and guide:
            words = [g.get("word") for g in guide if isinstance(g, dict)]
            print(f"  guide words: {', '.join(w for w in words if w)}")
        videos.extend(summarise(i) for i in items)
        if res.get("has_more") != 1:
            break
        offset += count
        time.sleep(2)  # search is the most watched endpoint; do not burst

    videos = videos[:args.num]
    summary_path = out_dir / f"{stamp}-summary.json"
    summary_path.write_text(json.dumps(
        {"keyword": args.keyword, "duration": args.duration,
         "videos": videos}, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"\n{len(videos)} videos for {args.keyword!r} -> {summary_path}")
    for n, v in enumerate(videos, 1):
        print(f"{n:>3}. {v['duration_s']:>6}s {str(v['likes']):>8} likes  "
              f"{v['url']}\n       {v['desc'][:80]}")
    sys.exit(0 if videos else 1)


if __name__ == "__main__":
    main()
