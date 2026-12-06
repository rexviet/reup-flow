"""Ranking: caption tier first, then SigLIP-B16 similarity between the cover and the product.

score = weight of the caption's tier + image_score (clamped to [0, 1]), where image_score is the
best cosine between the cover and any product crop. With the default weights (model 2, brand 1,
none 0) that orders by tier first and by image within a tier: the A+B method phase 1
registered before measuring. The weights are settings because phase 1 had only 3 products: its
reviewer found that counting a model-name caption the same as a brand caption (model weight 1)
did as well, and better on JisuLife, where one caption naming the model was the wrong product.
"""

import io
import logging
import math
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass

import torch
from PIL import Image

SIGLIP = ("ViT-B-16-SigLIP", "webli")
DOUYIN_HEADERS = {"User-Agent": "Mozilla/5.0", "Referer": "https://www.douyin.com/"}

Embed = Callable[[list[Image.Image]], torch.Tensor]

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class TierWeights:
    model: float = 2.0
    brand: float = 1.0
    none: float = 0.0

    def of(self, tier: int) -> float:
        return (self.none, self.brand, self.model)[tier]


def rank(candidates: Sequence[dict], weights: TierWeights) -> list[dict]:
    """Copies of the candidates with `score`, best first.

    `score` = tier weight + the image score clamped to [0, 1]; a cover that failed to load adds
    nothing (its score is the text part only). Clamping keeps the default weights' promise that a
    higher tier always ranks first, whatever the cosine. Equal scores go to the higher tier, then
    to the better raw image score (a missing image last), then to search order. A cosine that is
    not finite (NaN or infinity) counts as a missing image."""
    keyed = []
    for index, c in enumerate(candidates):
        image, weight = _finite(c["image_score"]), weights.of(c["text_tier"])
        score = weight + (0.0 if image is None else min(max(image, 0.0), 1.0))
        raw = float("-inf") if image is None else image
        keyed.append(
            ((-score, -weight, -raw, index), {**c, "image_score": image, "score": round(score, 4)})
        )
    return [c for _, c in sorted(keyed, key=lambda kc: kc[0])]


def image_scores(
    covers: Sequence[Image.Image | None], products: Sequence[Image.Image], embed: Embed
) -> list[float | None]:
    """Best cosine similarity between each cover and any product image; None for a cover that
    could not be loaded, or whose cosine is not finite (MPS has returned NaN features)."""
    present = [c for c in covers if c is not None]
    if not present:
        return [None] * len(covers)
    feats = torch.nn.functional.normalize(embed(present + list(products)).float(), dim=-1)
    cover_feats, product_feats = feats[: len(present)], feats[len(present) :]
    raw = [round(v, 4) for v in (cover_feats @ product_feats.T).max(dim=1).values.tolist()]
    bad = sum(not math.isfinite(v) for v in raw)
    if bad:
        # Otherwise indistinguishable from covers that failed to load.
        log.warning(
            "%d of %d cover similarities are not finite; scored as missing images", bad, len(raw)
        )
    best = iter(raw)
    return [None if c is None else _finite(next(best)) for c in covers]


def _finite(score: float | None) -> float | None:
    return score if score is not None and math.isfinite(score) else None


_siglip_lock = threading.Lock()
_siglip: tuple | None = None


def device() -> str:
    return "mps" if torch.backends.mps.is_available() else "cpu"


def siglip_embed(images: list[Image.Image]) -> torch.Tensor:
    """SigLIP-B16 image features, the model loaded once per process."""
    global _siglip
    with _siglip_lock:
        if _siglip is None:
            import open_clip

            model, _, preprocess = open_clip.create_model_and_transforms(
                SIGLIP[0], pretrained=SIGLIP[1], device=device()
            )
            _siglip = (model.eval(), preprocess)
    model, preprocess = _siglip
    batch = torch.stack([preprocess(im) for im in images]).to(device())
    with torch.no_grad():
        return model.encode_image(batch).float().cpu()


def load_image(data: bytes) -> Image.Image:
    return Image.open(io.BytesIO(data)).convert("RGB")
