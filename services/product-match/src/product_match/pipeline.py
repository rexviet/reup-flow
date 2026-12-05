"""Product in, ranked Douyin candidates out: keywords, search, crop, cover similarity, ranking."""

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

from PIL import Image

from product_match.crop import DEFAULT_MIN_SCORE, Detect, crop_product
from product_match.douyin_search import MOST_LIKED, RELEVANCE, Video, dedupe
from product_match.keywords import KeywordPlan, ProductInfo
from product_match.rank import Embed, TierWeights, image_scores, rank
from product_match.text_match import clean_tokens, match

# Up to 144 covers (3 queries x (32 + 16)): 16 at a time keeps the worst case (every cover at the
# 20 s timeout, worker.py) at 9 x 20 s, so with the downloader's own copy the request still ends
# inside the 10-minute lease.
COVER_DOWNLOADS = 16


@dataclass
class Deps:
    keywords: Callable[[ProductInfo], KeywordPlan]
    # (query, per_query, duration, sort_type)
    search: Callable[[str, int, str, str], list[Video]]
    detect: Detect
    fetch_image: Callable[[str], Image.Image | None]
    embed: Embed


@dataclass
class Options:
    per_query: int = 32
    # A second pass per query in most-liked order (one page by default; 0 skips it): relevance
    # search alone surfaces seller listings with a handful of likes and misses the viral videos.
    liked_per_query: int = 16
    duration: str = ""
    weights: TierWeights = field(default_factory=TierWeights)
    crop_min_score: float = DEFAULT_MIN_SCORE
    # Given values win over the LLM's; the LLM is asked only when one of the four is missing.
    queries: list[str] | None = None
    brand_tokens: list[str] | None = None
    model_tokens: list[str] | None = None
    category_en: str | None = None


def _resolve_plan(product: ProductInfo, deps: Deps, o: Options) -> dict:
    given = {
        "queries": o.queries,
        "brand_tokens": o.brand_tokens,
        "model_tokens": o.model_tokens,
        "category_en": o.category_en,
    }
    if any(v is None for v in given.values()):
        plan = deps.keywords(product).model_dump()
        return {k: plan[k] if v is None else v for k, v in given.items()}
    return given


def match_product(product: ProductInfo, image: Image.Image, deps: Deps, options: Options) -> dict:
    plan = _resolve_plan(product, deps, options)
    tokens = clean_tokens(brand=plan["brand_tokens"], model=plan["model_tokens"])

    passes = [(RELEVANCE, options.per_query)]
    if options.liked_per_query > 0:
        passes.append((MOST_LIKED, options.liked_per_query))
    # Relevance results first, so a video both passes find keeps its relevance query and order.
    videos = dedupe(
        [
            v
            for sort_type, count in passes
            for q in plan["queries"]
            for v in deps.search(q, count, options.duration, sort_type)
        ]
    )

    crop = crop_product(image, plan["category_en"], deps.detect, min_score=options.crop_min_score)
    with ThreadPoolExecutor(COVER_DOWNLOADS) as pool:
        covers = list(
            pool.map(lambda v: deps.fetch_image(v.cover_url) if v.cover_url else None, videos)
        )
    scores = image_scores(covers, crop.images, deps.embed)

    candidates = []
    for video, score in zip(videos, scores, strict=True):
        text = match(video.desc, tokens)
        candidates.append(
            {
                **video.as_dict(),
                "text_tier": text.tier,
                "image_score": score,
                "matched_tokens": text.matched_tokens,
            }
        )

    return {
        "queries": plan["queries"],
        "tokens": {"brand": list(tokens.brand), "model": list(tokens.model)},
        "crop": {
            "query": plan["category_en"],
            "boxes": 0 if crop.fallback else len(crop.images),
            "top_score": None if crop.top_score is None else round(crop.top_score, 4),
            "fallback": crop.fallback,
        },
        "candidates": rank(candidates, options.weights),
    }
