#!/usr/bin/env python
"""Spike: Douyin video -> identify product -> ranked Shopee VN listings.

Steps (each caches its output under data/spikes/reverse-shopee/, so a rerun
only redoes what is missing):
  media     cover + 3 frames (25/50/75%) from the detail JSON saved by
            scripts/spike-douyin-detail.py (lowest bitrate rendition).
  identify  one vision LLM call per video via OpenRouter (LOCALIZER_MODEL):
            brand, product type, model, 3 Vietnamese Shopee keywords.
  search    addlivetag market.php per keyword (sort=sold_30d, limit=40).
  rank      SigLIP-B16 max-cosine between each listing image and the video
            images; optional OWLv2-crop variant. Scores vs accepted.json.

The rule is fixed in data/spikes/reverse-shopee/preregistration.md.
Keys (OPENROUTER_API_KEY, ADD_LIVE_TAG_API_KEY) come from env or .env and
are only ever sent as headers; never printed.

Run:
    services/product-match/.venv/bin/python scripts/spike-reverse-shopee.py media identify search
    <clip-venv>/bin/python scripts/spike-reverse-shopee.py rank
"""
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data/spikes/reverse-shopee"
# SPIKE_VARIANT=-short: post-hoc ablation (not the gate) asking for short keywords.
VARIANT = os.getenv("SPIKE_VARIANT", "")
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"


def env(name, default=None):
    v = os.getenv(name, "").strip()
    if not v and (ROOT / ".env").is_file():
        for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
            if line.startswith(name + "="):
                v = line.split("=", 1)[1].strip().strip("'\"")
    return v or default


def testset():
    return json.loads((DATA / "testset.json").read_text())


def detail(aid):
    return json.loads((DATA / "detail" / f"{aid}.json").read_text())["aweme_detail"]


def fetch(urls, dest, referer="https://www.douyin.com/"):
    """First URL of `urls` (a str or a list of mirrors) that answers."""
    if dest.exists() and dest.stat().st_size:
        return dest
    err = None
    for url in [urls] if isinstance(urls, str) else urls:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": referer})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                dest.write_bytes(r.read())
            return dest
        except Exception as exc:  # noqa: BLE001 - try the next mirror
            err = exc
    raise RuntimeError(f"download failed: {type(err).__name__}")


# ---------------------------------------------------------------- media
def media():
    for t in testset():
        aid = t["aweme_id"]
        d = detail(aid)
        out = DATA / "media" / aid
        out.mkdir(parents=True, exist_ok=True)
        cover = (d["video"].get("origin_cover") or d["video"].get("cover") or {}).get("url_list")
        fetch(cover, out / "cover.jpg")
        frames = [out / f"frame{k}.jpg" for k in (1, 2, 3)]
        if all(f.exists() for f in frames):
            continue
        rates = sorted(d["video"].get("bit_rate") or [], key=lambda b: b.get("bit_rate") or 0)
        url = (rates[0]["play_addr"]["url_list"] if rates
               else d["video"]["play_addr"]["url_list"])
        t0 = time.monotonic()
        mp4 = fetch(url, out / "video.mp4")
        dur = d["duration"] / 1000
        for k, f in zip((0.25, 0.5, 0.75), frames):
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{dur * k:.2f}",
                            "-i", str(mp4), "-frames:v", "1", "-q:v", "3", str(f)], check=True)
        mp4.unlink()
        print(f"media {aid}: {time.monotonic() - t0:.1f}s")
        time.sleep(2)


# ------------------------------------------------------------- identify
PROMPT = """Bạn xem một video bán hàng Douyin (ảnh bìa + 3 khung hình) và mô tả của nó.
Xác định sản phẩm chính được giới thiệu và viết từ khoá để tìm đúng mẫu đó trên Shopee Việt Nam.

Mô tả video: {desc}
Tóm tắt nội dung (do Douyin tạo, có thể trống): {abstract}

Trả về JSON đúng dạng sau, không thêm gì khác:
{{"brand": "tên thương hiệu bằng chữ Latin như bán ở VN (vd Xiaomi, Deli, Bear) hoặc null",
  "brand_zh": "tên thương hiệu tiếng Trung hoặc null",
  "product_type_vi": "loại sản phẩm tiếng Việt",
  "product_type_en": "loại sản phẩm tiếng Anh ngắn gọn, dùng cho bộ phát hiện vật thể (vd 'a handheld fan')",
  "model": "mã/tên mẫu nếu thấy (vd 'Life7', 'Night Light 3'), không đoán, hoặc null",
  "keywords_vi": ["3 từ khoá tìm Shopee VN tiếng Việt, cụ thể nhất trước: thương hiệu + loại + mẫu; rồi thương hiệu + loại; rồi loại + đặc điểm nhận dạng"],
  "confidence": "high|medium|low"}}"""


PROMPT_SHORT = PROMPT.replace(
    '"keywords_vi": ["3 từ khoá tìm Shopee VN tiếng Việt, cụ thể nhất trước: thương hiệu + loại + mẫu; rồi thương hiệu + loại; rồi loại + đặc điểm nhận dạng"]',
    '"keywords_vi": ["3 từ khoá NGẮN 2-4 từ, dùng đúng từ người bán Shopee VN hay đặt trong tên sản phẩm (vd \'máy xay ăn dặm\', không phải \'máy chế biến thức ăn dặm\'): 1) loại sản phẩm + thương hiệu; 2) thương hiệu + mẫu nếu có mẫu, nếu không thì thương hiệu + loại viết khác; 3) chỉ loại sản phẩm ngắn"]')


def b64(path):
    return "data:image/jpeg;base64," + base64.b64encode(path.read_bytes()).decode()


def identify():
    key, base = env("OPENROUTER_API_KEY"), env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
    model = os.getenv("SPIKE_MODEL") or env("LOCALIZER_MODEL")
    if not key or not model:
        sys.exit("OPENROUTER_API_KEY / LOCALIZER_MODEL not set")
    out = DATA / f"identify{VARIANT}"
    out.mkdir(exist_ok=True)
    prompt = PROMPT_SHORT if VARIANT == "-short" else PROMPT
    for t in testset():
        aid = t["aweme_id"]
        dest = out / f"{aid}.json"
        if dest.exists():
            continue
        d = detail(aid)
        abstract = (d.get("recommend_chapter_info") or {}).get("chapter_abstract") or ""
        m = DATA / "media" / aid
        content = [{"type": "text", "text": prompt.format(desc=d.get("desc") or "", abstract=abstract)}]
        for name in ("cover.jpg", "frame1.jpg", "frame2.jpg", "frame3.jpg"):
            if (m / name).exists():
                content.append({"type": "image_url", "image_url": {"url": b64(m / name)}})
        body = {"model": model, "temperature": 0, "reasoning": {"enabled": False},
                "usage": {"include": True}, "response_format": {"type": "json_object"},
                "messages": [{"role": "user", "content": content}]}
        req = urllib.request.Request(base.rstrip("/") + "/chat/completions",
                                     data=json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {key}",
                                              "Content-Type": "application/json"})
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                res = json.loads(r.read())
        except urllib.error.HTTPError as exc:
            print(f"identify {aid}: HTTP {exc.code} {exc.read()[:300]!r}")
            continue
        ms = round((time.monotonic() - t0) * 1000)
        text = res["choices"][0]["message"]["content"]
        try:
            parsed = json.loads(text.strip().removeprefix("```json").removesuffix("```"))
        except ValueError:
            parsed = {"raw": text}
        rec = {"model": res.get("model"), "latency_ms": ms, "usage": res.get("usage"),
               "result": parsed}
        dest.write_text(json.dumps(rec, ensure_ascii=False, indent=1))
        u = res.get("usage") or {}
        print(f"identify {aid}: {ms}ms tok={u.get('prompt_tokens')}/{u.get('completion_tokens')} "
              f"cost={u.get('cost')} -> {json.dumps(parsed, ensure_ascii=False)[:200]}")


# --------------------------------------------------------------- search
def market(q, limit=40):
    key = env("ADD_LIVE_TAG_API_KEY")
    if not key:
        sys.exit("ADD_LIVE_TAG_API_KEY not set")
    out = DATA / "market"
    out.mkdir(exist_ok=True)
    dest = out / (hashlib.sha1(f"{q}|{limit}".encode()).hexdigest()[:16] + ".json")
    if dest.exists():
        return json.loads(dest.read_text())
    url = "https://data.addlivetag.com/search/market.php?" + urllib.parse.urlencode(
        {"q": q, "sort": "sold_30d", "limit": limit})
    req = urllib.request.Request(url, headers={"X-API-Key": key, "User-Agent": "reup-flow-spike/1.0"})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as exc:
        data = {"status": "http_error", "code": exc.code}
    data["_q"], data["_latency_ms"] = q, round((time.monotonic() - t0) * 1000)
    dest.write_text(json.dumps(data, ensure_ascii=False, indent=1))
    time.sleep(1)
    return data


def search():
    for t in testset():
        aid = t["aweme_id"]
        ident = json.loads((DATA / f"identify{VARIANT}" / f"{aid}.json").read_text())["result"]
        pool, seen = [], set()
        for q in ident.get("keywords_vi") or []:
            data = market(q)
            sq = data.get("query") or {}
            print(f"search {aid} {q!r}: {data.get('status')} total="
                  f"{(data.get('market') or {}).get('totalProducts')} mode={sq.get('matchMode')} "
                  f"relaxed={sq.get('relaxed')} {data.get('_latency_ms')}ms")
            for p in data.get("products") or []:
                if p["itemId"] not in seen:
                    seen.add(p["itemId"])
                    pool.append({k: p.get(k) for k in ("itemId", "shopId", "productName",
                                                       "shopName", "imageUrl", "price", "sold30d")}
                                | {"query": q})
        (DATA / f"pool{VARIANT}").mkdir(exist_ok=True)
        (DATA / f"pool{VARIANT}" / f"{aid}.json").write_text(json.dumps(pool, ensure_ascii=False, indent=1))


# ----------------------------------------------------------------- rank
def rank():
    import open_clip
    import torch
    from PIL import Image

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model, _, pre = open_clip.create_model_and_transforms("ViT-B-16-SigLIP", pretrained="webli",
                                                          device=device)
    model.eval()
    img_dir = DATA / "shopee-img"
    img_dir.mkdir(exist_ok=True)
    accepted = json.loads((DATA / "accepted.json").read_text())

    def emb(images):
        with torch.no_grad():
            f = model.encode_image(torch.stack([pre(i) for i in images]).to(device)).float()
        return f / f.norm(dim=-1, keepdim=True)

    crops_on = os.getenv("SPIKE_CROPS") == "1"
    if crops_on:
        from torchvision.ops import nms
        from transformers import Owlv2ForObjectDetection, Owlv2Processor
        owl_p = Owlv2Processor.from_pretrained("google/owlv2-base-patch16-ensemble")
        owl_m = Owlv2ForObjectDetection.from_pretrained("google/owlv2-base-patch16-ensemble").eval()

        def crop(im, query):
            W, H = im.size
            inp = owl_p(text=[[query]], images=im, return_tensors="pt")
            with torch.no_grad():
                o = owl_m(**inp)
            side = max(W, H)
            r = owl_p.post_process_grounded_object_detection(
                o, threshold=0.0, target_sizes=torch.tensor([[side, side]]))[0]
            keep = nms(r["boxes"], r["scores"], 0.3)
            b = r["boxes"][keep][0].tolist()
            px, py = 0.05 * (b[2] - b[0]), 0.05 * (b[3] - b[1])
            return im.crop((max(0, b[0] - px), max(0, b[1] - py), min(W, b[2] + px), min(H, b[3] + py)))

    rows = []
    for t in testset():
        aid, prod = t["aweme_id"], t["product"]
        acc = {str(a["itemId"]): a for a in accepted[prod]}
        pool = json.loads((DATA / f"pool{VARIANT}" / f"{aid}.json").read_text())
        ident = json.loads((DATA / f"identify{VARIANT}" / f"{aid}.json").read_text())["result"]
        m = DATA / "media" / aid
        vids = [Image.open(m / n).convert("RGB") for n in
                ("cover.jpg", "frame1.jpg", "frame2.jpg", "frame3.jpg") if (m / n).exists()]
        q = emb(vids)
        qc = emb([crop(v, ident.get("product_type_en") or "a product") for v in vids]) if crops_on else None
        cand_imgs, ok = [], []
        for p in pool:
            try:
                f = fetch(p["imageUrl"], img_dir / f"{p['itemId']}.jpg", referer="https://shopee.vn/")
                cand_imgs.append(Image.open(f).convert("RGB"))
                ok.append(True)
            except Exception:  # noqa: BLE001
                cand_imgs.append(Image.new("RGB", (64, 64)))
                ok.append(False)
        scores = crop_scores = [-1.0] * len(pool)
        if pool:
            c = emb(cand_imgs)
            scores = [s if o else -1.0 for s, o in zip((c @ q.T).max(dim=1).values.tolist(), ok)]
            if crops_on:
                crop_scores = [s if o else -1.0 for s, o in zip((c @ qc.T).max(dim=1).values.tolist(), ok)]

        def ranks(sc):
            order = sorted(range(len(pool)), key=lambda i: (-sc[i], i))
            pos = [r + 1 for r, i in enumerate(order) if str(pool[i]["itemId"]) in acc]
            return order, (pos[0] if pos else None)

        order, best = ranks(scores)
        _, best_pool = ranks([-i for i in range(len(pool))])
        _, best_crop = ranks(crop_scores) if crops_on else (None, None)
        strict = {k for k, a in acc.items() if not a.get("post_hoc")}
        best_strict = next((r + 1 for r, i in enumerate(order) if str(pool[i]["itemId"]) in strict), None)
        rows.append({"aweme_id": aid, "product": prod, "pool": len(pool),
                     "recall_any": best is not None, "rank_siglip": best,
                     "rank_siglip_strict": best_strict,
                     "rank_pool_order": best_pool, "rank_crop": best_crop,
                     "top5": [{"itemId": pool[i]["itemId"], "score": round(scores[i], 3),
                               "accepted": str(pool[i]["itemId"]) in acc,
                               "name": pool[i]["productName"][:70]} for i in order[:5]]})
        print(f"rank {prod:9} {aid}: pool={len(pool)} siglip={best} strict={best_strict} "
              f"pool_order={best_pool} crop={best_crop}")
    (DATA / f"results{VARIANT}.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    n = len(rows)
    for key in ("rank_siglip", "rank_siglip_strict", "rank_pool_order", "rank_crop"):
        r = [x[key] for x in rows]
        print(f"{key:20} recall={sum(v is not None for v in r)}/{n} "
              f"top1={sum(v == 1 for v in r if v)}/{n} top5={sum(v <= 5 for v in r if v)}/{n}")


if __name__ == "__main__":
    steps = {"media": media, "identify": identify, "search": search, "rank": rank}
    for s in sys.argv[1:]:
        steps[s]()
