"""`product-match`: one product in, the ranked Douyin candidates as JSON on stdout.

Errors go to stderr as one line (never a cookie, key or reply) with exit code 1.
"""

import argparse
import contextlib
import json
import sys
import traceback
from pathlib import Path

import httpx
from PIL import Image
from pydantic import ValidationError

from product_match.config import Settings
from product_match.crop import DEFAULT_MIN_SCORE, owlv2_detect
from product_match.douyin_search import CookieError, SearchError, cookie_from_redis, open_searcher
from product_match.keywords import KeywordError, ProductInfo, generate_keywords
from product_match.pipeline import Deps, Options, match_product
from product_match.rank import DOUYIN_HEADERS, TierWeights, load_image, siglip_embed

COVER_TIMEOUT_SECONDS = 20.0


def _csv(value: str) -> list[str]:
    return [part.strip() for part in value.split(",") if part.strip()]


def _nonempty_csv(value: str) -> list[str]:
    parts = _csv(value)
    if not parts:
        raise argparse.ArgumentTypeError("must not be empty")
    return parts


def _nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must not be empty")
    return value.strip()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(prog="product-match", description=__doc__.split("\n")[0])
    ap.add_argument("--name", required=True, help="product name (Shopee title)")
    ap.add_argument("--category", default="")
    ap.add_argument("--price", type=float)
    ap.add_argument("--image-url", required=True, help="main product image: URL or file path")
    ap.add_argument(
        "--queries", type=_nonempty_csv, help="comma-separated Douyin queries (skip the LLM's)"
    )
    ap.add_argument("--brand-tokens", type=_csv, help="comma-separated caption brand tokens")
    ap.add_argument(
        "--model-tokens", type=_csv, help="comma-separated caption model tokens ('' for none)"
    )
    ap.add_argument(
        "--category-en", type=_nonempty, help="English product type for the crop detector"
    )
    ap.add_argument("--per-query", type=int, default=32, help="videos per query (pages of 16)")
    ap.add_argument(
        "--liked-per-query",
        type=int,
        default=Options.liked_per_query,
        help="extra videos per query from the most-liked search (0 skips that pass)",
    )
    ap.add_argument("--duration", default="", help="'' any, 0-1 under 1 min, 1-5, 5-10000")
    ap.add_argument(
        "--model-weight",
        type=float,
        default=TierWeights.model,
        help="score added when a caption names the model",
    )
    ap.add_argument(
        "--brand-weight",
        type=float,
        default=TierWeights.brand,
        help="score added when a caption names only the brand",
    )
    ap.add_argument(
        "--crop-min-score",
        type=float,
        default=DEFAULT_MIN_SCORE,
        help="best detection score under which the uncropped image is used",
    )
    return ap.parse_args(argv)


def _read_image(src: str, http: httpx.Client) -> Image.Image:
    if src.startswith(("http://", "https://")):
        response = http.get(src, follow_redirects=True)
        response.raise_for_status()
        return load_image(response.content)
    return load_image(Path(src).read_bytes())


def _fetcher(http: httpx.Client):
    def fetch(url: str) -> Image.Image | None:
        try:
            response = http.get(url, headers=DOUYIN_HEADERS, follow_redirects=True)
            response.raise_for_status()
            return load_image(response.content)
        except Exception:  # noqa: BLE001 - a cover that cannot load keeps its video, no image score
            return None

    return fetch


def _cookie(settings: Settings) -> str:
    if settings.redis_url is None:
        raise CookieError("REDIS_URL is not set")
    import redis

    client = redis.Redis.from_url(
        settings.redis_url.get_secret_value(), socket_timeout=5, socket_connect_timeout=5
    )
    try:
        return cookie_from_redis(client)
    except redis.RedisError as exc:
        raise CookieError(f"Redis unavailable: {type(exc).__name__}") from None
    finally:
        client.close()


def _fail(message: str) -> int:
    print(f"product-match: {message}", file=sys.stderr)
    return 1


def _where(exc: BaseException) -> str:
    """`file:line` of the frame that raised: enough to find a bug, and it carries no data."""
    frames = traceback.extract_tb(exc.__traceback__)
    return f"{Path(frames[-1].filename).name}:{frames[-1].lineno}" if frames else "?"


def _run(args: argparse.Namespace) -> dict | int:
    try:
        settings = Settings()
    except ValidationError as exc:
        names = ", ".join(str(e["loc"][0]) for e in exc.errors() if e.get("loc"))
        return _fail(f"invalid settings: {names}")
    product = ProductInfo(name=args.name, category=args.category, price=args.price)
    options = Options(
        per_query=args.per_query,
        liked_per_query=args.liked_per_query,
        duration=args.duration,
        weights=TierWeights(model=args.model_weight, brand=args.brand_weight),
        crop_min_score=args.crop_min_score,
        queries=args.queries,
        brand_tokens=args.brand_tokens,
        model_tokens=args.model_tokens,
        category_en=args.category_en,
    )
    with httpx.Client(timeout=httpx.Timeout(COVER_TIMEOUT_SECONDS, connect=5)) as http:
        try:
            image = _read_image(args.image_url, http)
        except Exception as exc:  # noqa: BLE001 - any failure here is about the image
            return _fail(f"could not read the product image: {type(exc).__name__}")
        try:
            searcher = open_searcher(settings.douyin_spider_dir, _cookie(settings))
            deps = Deps(
                keywords=lambda p: generate_keywords(p, settings),
                search=searcher.search,
                detect=owlv2_detect,
                fetch_image=_fetcher(http),
                embed=siglip_embed,
            )
            return match_product(product, image, deps, options)
        except (CookieError, SearchError, KeywordError) as exc:
            return _fail(str(exc))
        except Exception as exc:  # noqa: BLE001
            # A library error's text may hold a signed URL or a reply: the type and place only.
            return _fail(f"unexpected {type(exc).__name__} at {_where(exc)}")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out = sys.stdout
    if hasattr(out, "reconfigure"):
        out.reconfigure(encoding="utf-8")
    # stdout carries the JSON only: anything a library prints while it runs goes to stderr.
    with contextlib.redirect_stdout(sys.stderr):
        result = _run(args)
    if isinstance(result, int):
        return result
    json.dump(result, out, ensure_ascii=False, indent=1)
    out.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
