"""Crop the product out of the Shopee main image before comparing it with covers.

Main images are often banners: large text, a promotion panel and a small product. Compared whole,
SigLIP matched "a picture from this brand" more than the product (phase 1). An open-vocabulary
detector (OWL-ViT v2) finds the product boxes from a plain English product type.
"""

import math
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass

import torch
from PIL import Image
from torchvision.ops import nms

OWLV2 = "google/owlv2-base-patch16-ensemble"
# Phase 1's rules: overlapping boxes merged at IoU 0.3, boxes kept down to half the best score,
# at most 3, each padded by 5% per side.
NMS_IOU = 0.3
RELATIVE_FLOOR = 0.5
MAX_BOXES = 3
PAD = 0.05
# A box left thinner than this inside the image (it lay mostly in the padding) is not a crop.
MIN_SIDE = 2.0
# Under this best detection score the boxes are not trusted and the original image is used.
# Phase 1 saw 0.25-0.50 on clean product shots and 0.038 on a banner whose boxes were right by
# luck; 0.1 sits between the two and is a guess, not a measurement.
DEFAULT_MIN_SCORE = 0.1

Box = tuple[float, float, float, float]
Detect = Callable[[Image.Image, str], tuple[Sequence, Sequence]]


@dataclass
class CropResult:
    images: list[Image.Image]
    top_score: float | None
    fallback: bool


def select_boxes(
    boxes: Sequence, scores: Sequence, *, width: int, height: int, min_score: float
) -> list[tuple[Box, float]]:
    """The product boxes to crop, padded and clamped to the image, best first. Empty when there
    is no box or the best scores under `min_score`."""
    if len(scores) == 0:
        return []
    b = torch.as_tensor(boxes, dtype=torch.float32).reshape(-1, 4)
    s = torch.as_tensor(scores, dtype=torch.float32).reshape(-1)
    top = s.max().item()
    if top < min_score:
        return []
    keep = nms(b, s, NMS_IOU)
    chosen = [(b[i].tolist(), s[i].item()) for i in keep if s[i].item() >= RELATIVE_FLOOR * top]
    out = []
    for (x0, y0, x1, y1), score in chosen[:MAX_BOXES]:
        px, py = PAD * (x1 - x0), PAD * (y1 - y0)
        # Every side clamped to the image: OWLv2 also returns boxes in the square's padding.
        box = tuple(
            float(min(max(v, 0.0), limit))
            for v, limit in (
                (x0 - px, width),
                (y0 - py, height),
                (x1 + px, width),
                (y1 + py, height),
            )
        )
        if box[2] - box[0] >= MIN_SIDE and box[3] - box[1] >= MIN_SIDE:
            out.append((box, score))
    return out


def crop_product(image: Image.Image, query: str, detect: Detect, *, min_score: float) -> CropResult:
    boxes, scores = detect(image, query)
    top = max((float(s) for s in scores), default=None)
    kept = select_boxes(boxes, scores, width=image.width, height=image.height, min_score=min_score)
    if not kept:
        return CropResult(images=[image], top_score=top, fallback=True)
    crops = [
        image.crop((math.floor(x0), math.floor(y0), math.ceil(x1), math.ceil(y1)))
        for (x0, y0, x1, y1), _ in kept
    ]
    return CropResult(images=crops, top_score=top, fallback=False)


_owl_lock = threading.Lock()
_owl: tuple | None = None


def owlv2_detect(image: Image.Image, query: str) -> tuple[torch.Tensor, torch.Tensor]:
    """Every OWLv2 box for `query` (threshold 0), in the image's pixels; the model is loaded once
    per process."""
    global _owl
    with _owl_lock:
        if _owl is None:
            from transformers import Owlv2ForObjectDetection, Owlv2Processor

            _owl = (
                Owlv2Processor.from_pretrained(OWLV2),
                Owlv2ForObjectDetection.from_pretrained(OWLV2).eval(),
            )
    processor, model = _owl
    inputs = processor(text=[[query]], images=image, return_tensors="pt")
    with torch.no_grad():
        outputs = model(**inputs)
    # The processor pads the image to a square (bottom and right), so boxes are in its pixels.
    side = max(image.width, image.height)
    result = processor.post_process_grounded_object_detection(
        outputs, threshold=0.0, target_sizes=torch.tensor([[side, side]])
    )[0]
    return result["boxes"], result["scores"]
