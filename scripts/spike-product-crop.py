#!/usr/bin/env python
"""Spike: crop the product out of a Shopee banner main image (OWL-ViT v2).

A banner main image (big text, promo panel, small product) ranked the right
Douyin covers badly with SigLIP; cropping the product first fixed one of the
two failing products in phase 1. This is the crop step on its own.

Keeps boxes after NMS (IoU 0.3) scoring >= 0.5 x the top score, at most 3,
pads each by 5%, and writes <out_prefix>-crop<k>.jpg plus <out_prefix>-crops.json.
Feed every crop to scripts/spike-clip-match.py as repeated --product; it takes
the max similarity over them.

What this proves:   a zero-shot detector with a plain English product-type
                    query finds the product boxes in a banner.
What it does NOT:   that the crop is right for every banner; eyeball the crops.

Setup (once, in the same venv as spike-clip-match.py):
    VIRTUAL_ENV=<venv> uv pip install transformers   # tested with 5.24.1

Run:
    <venv>/bin/python scripts/spike-product-crop.py \
        data/spikes/phase1-gate/products/54859376011.jpg "a round night light" \
        data/spikes/phase1-gate/crops/xiaomi
"""
import json
import sys

import torch
from PIL import Image
from torchvision.ops import nms
from transformers import Owlv2ForObjectDetection, Owlv2Processor

image_path, query, out_prefix = sys.argv[1:4]
MODEL = "google/owlv2-base-patch16-ensemble"

image = Image.open(image_path).convert("RGB")
W, H = image.size
processor = Owlv2Processor.from_pretrained(MODEL)
model = Owlv2ForObjectDetection.from_pretrained(MODEL).eval()
inputs = processor(text=[[query]], images=image, return_tensors="pt")
with torch.no_grad():
    outputs = model(**inputs)
# OWLv2 pads the image to a square, so boxes are relative to max(W, H).
side = max(W, H)
res = processor.post_process_grounded_object_detection(
    outputs, threshold=0.0, target_sizes=torch.tensor([[side, side]]))[0]
boxes, scores = res["boxes"], res["scores"]
keep = nms(boxes, scores, 0.3)
boxes, scores = boxes[keep], scores[keep]
top = scores.max().item()
chosen = [(b.tolist(), s.item()) for b, s in zip(boxes, scores)
          if s.item() >= 0.5 * top][:3]

meta = []
for k, (b, s) in enumerate(chosen, 1):
    x0, y0, x1, y1 = b
    px, py = 0.05 * (x1 - x0), 0.05 * (y1 - y0)
    box = (max(0, x0 - px), max(0, y0 - py), min(W, x1 + px), min(H, y1 + py))
    path = f"{out_prefix}-crop{k}.jpg"
    image.crop(box).save(path, quality=92)
    meta.append({"path": path, "score": round(s, 4),
                 "box": [round(v) for v in box]})
    print(f"{path} score={s:.3f} box={[round(v) for v in box]}")
json.dump({"query": query, "top_score": round(top, 4), "crops": meta},
          open(f"{out_prefix}-crops.json", "w"), indent=1)
