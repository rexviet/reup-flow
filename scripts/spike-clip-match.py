#!/usr/bin/env python
"""Spike: can CLIP pick the Douyin videos that show the Shopee product?

Embeds the product image(s) and every Douyin cover from a search summary
(scripts/spike-douyin-keyword-search.py output), ranks covers by cosine
similarity, and, given the videos a human judged to be the product
(--truth), reports whether the scores separate them from the rest.

What this proves:   whether one product image (or several) ranks the right
                    videos first, per model, and where a threshold could sit.
What it does NOT:   how it behaves on other products; covers only, no frames.

Setup (once):
    uv venv -p 3.12 <venv>
    VIRTUAL_ENV=<venv> uv pip install torch torchvision open_clip_torch pillow

Run:
    <venv>/bin/python scripts/spike-clip-match.py \
        --summary data/spikes/douyin-search/<stamp>-summary.json \
        --product data/spikes/shopee-product/26293993569-images/img1.jpg \
        --truth 1,3,8,12,14,16
"""
import argparse
import hashlib
import io
import json
import urllib.request
from pathlib import Path

MODELS = {
    "vit-b-32": ("ViT-B-32", "laion2b_s34b_b79k"),
    "vit-l-14": ("ViT-L-14", "laion2b_s32b_b82k"),
    "siglip-b16": ("ViT-B-16-SigLIP", "webli"),
}


def load_image(src, cache_dir):
    from PIL import Image
    if str(src).startswith("http"):
        cached = cache_dir / (hashlib.sha1(src.encode()).hexdigest() + ".jpg")
        if not cached.exists():
            req = urllib.request.Request(src, headers={
                "User-Agent": "Mozilla/5.0",
                "Referer": "https://www.douyin.com/"})
            cached.write_bytes(urllib.request.urlopen(req, timeout=20).read())
        src = cached
    return Image.open(io.BytesIO(Path(src).read_bytes())).convert("RGB")


def embed(model, preprocess, device, images):
    import torch
    batch = torch.stack([preprocess(im) for im in images]).to(device)
    with torch.no_grad():
        feats = model.encode_image(batch).float()
    return feats / feats.norm(dim=-1, keepdim=True)


def auc(pos, neg):
    """Probability a true video outscores a wrong one (1.0 = perfect)."""
    if not pos or not neg:
        return None
    wins = sum((p > n) + 0.5 * (p == n) for p in pos for n in neg)
    return wins / (len(pos) * len(neg))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--summary", required=True)
    ap.add_argument("--product", action="append", required=True,
                    help="product image path or URL (repeatable)")
    ap.add_argument("--truth", default="",
                    help="1-based ranks in the summary that show the product")
    ap.add_argument("--models", default="vit-b-32,siglip-b16,vit-l-14")
    ap.add_argument("--cache", default="data/spikes/clip-cache")
    args = ap.parse_args()

    import open_clip
    import torch

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    videos = json.loads(Path(args.summary).read_text())["videos"]
    covers = [load_image(v["cover"], cache) for v in videos]
    products = [load_image(p, cache) for p in args.product]
    truth = {int(t) for t in args.truth.split(",") if t.strip()}
    print(f"{len(videos)} covers, {len(products)} product image(s), "
          f"truth={sorted(truth)}, device={device}")

    for key in args.models.split(","):
        arch, weights = MODELS[key]
        model, _, preprocess = open_clip.create_model_and_transforms(
            arch, pretrained=weights, device=device)
        model.eval()
        p = embed(model, preprocess, device, products)
        c = embed(model, preprocess, device, covers)
        # Best match over the product images, per cover.
        scores = (c @ p.T).max(dim=1).values.tolist()
        ranked = sorted(range(len(videos)), key=lambda i: -scores[i])
        pos = [scores[i] for i in range(len(videos)) if i + 1 in truth]
        neg = [scores[i] for i in range(len(videos)) if i + 1 not in truth]
        top_k = ranked[:len(truth)] if truth else ranked[:6]
        hits = sum(i + 1 in truth for i in top_k)
        a = auc(pos, neg)
        print(f"\n== {key}: AUC={a if a is None else round(a, 3)} "
              f"top-{len(top_k)} hits={hits}/{len(truth) or '-'}")
        if pos and neg:
            print(f"   true min={min(pos):.3f}  wrong max={max(neg):.3f}  "
                  f"gap={min(pos) - max(neg):+.3f}")
        print("   rank: " + "  ".join(
            f"#{i + 1}{'*' if i + 1 in truth else ''}={scores[i]:.3f}"
            for i in ranked))


if __name__ == "__main__":
    main()
