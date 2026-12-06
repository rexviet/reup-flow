import torch
from PIL import Image

from product_match import pipeline
from product_match.douyin_search import MOST_LIKED, RELEVANCE, parse_page
from product_match.keywords import KeywordPlan, ProductInfo
from product_match.pipeline import Deps, Options, match_product
from product_match.rank import TierWeights, image_scores

from .support import load_json

PRODUCT = ProductInfo(name="Đèn ngủ Xiaomi Night Light 3", category="Đèn ngủ")
PLAN = KeywordPlan(
    brand_zh="米家",
    category_zh="感应夜灯",
    category_en="a round night light",
    brand_tokens=["小米", "米家", "Xiaomi", "Mijia"],
    model_tokens=["夜灯3", "Night Light 3"],
    queries=["米家 感应夜灯3", "小米 夜灯3"],
)
# Search order of the real Xiaomi page 1; phase 1's labels mark 2, 3, 6, 8, 11 and 12 right.
PAGE = load_json("xiaomi-page1.json")


def color_of(url: str) -> float:
    """A fake cover 'colour' per video, so the fake embedder can score it."""
    return (int(url.rsplit("/", 1)[-1][:2], 36) % 10) / 10


def deps(calls: dict, *, broken_cover: str | None = None, liked_page: dict = PAGE) -> Deps:
    def keywords(product):
        calls.setdefault("keywords", []).append(product)
        return PLAN

    def search(query, per_query, duration, sort_type):
        calls.setdefault("search", []).append((query, per_query, duration, sort_type))
        return parse_page(liked_page if sort_type == MOST_LIKED else PAGE, query)

    def detect(image, query):
        calls.setdefault("detect", []).append(query)
        return [[0, 0, 10, 10]], [0.4]

    def fetch_image(url):
        if url == broken_cover:
            return None
        return Image.new("RGB", (4, 4), (int(255 * color_of(url)), 0, 0))

    def embed(images):
        # A unit vector at an angle set by the red channel: covers whose red is close to the
        # product's (red 0) score high.
        angles = torch.tensor([im.getpixel((0, 0))[0] / 255 for im in images])
        return torch.stack([torch.cos(angles), torch.sin(angles)], dim=1)

    return Deps(
        keywords=keywords, search=search, detect=detect, fetch_image=fetch_image, embed=embed
    )


def product_image():
    return Image.new("RGB", (40, 40), (0, 0, 0))


def test_output_has_queries_tokens_crop_and_ranked_candidates():
    calls = {}
    out = match_product(PRODUCT, product_image(), deps(calls), Options(per_query=32))
    assert out["queries"] == PLAN.queries
    assert out["tokens"] == {
        "brand": ["小米", "米家", "xiaomi", "mijia"],
        "model": ["夜灯3", "nightlight3"],
    }
    assert out["crop"] == {
        "query": "a round night light",
        "boxes": 1,
        "top_score": 0.4,
        "fallback": False,
    }
    # Both queries return the same page: deduped to 16.
    assert len(out["candidates"]) == 16
    first = out["candidates"][0]
    assert set(first) == {
        "aweme_id",
        "url",
        "cover_url",
        "desc",
        "duration_s",
        "likes",
        "author",
        "query",
        "score",
        "text_tier",
        "image_score",
        "matched_tokens",
    }
    tiers = [c["text_tier"] for c in out["candidates"]]
    assert tiers == sorted(tiers, reverse=True)
    top6 = {c["aweme_id"] for c in out["candidates"][:6]}
    labelled = {PAGE["data"][n - 1]["aweme_info"]["aweme_id"] for n in (2, 3, 6, 8, 11, 12)}
    assert top6 == labelled
    # The relevance pass for every query, then one page of the most-liked pass for each.
    assert calls["search"] == [
        ("米家 感应夜灯3", 32, "", RELEVANCE),
        ("小米 夜灯3", 32, "", RELEVANCE),
        ("米家 感应夜灯3", 16, "", MOST_LIKED),
        ("小米 夜灯3", 16, "", MOST_LIKED),
    ]
    assert calls["detect"] == ["a round night light"]


def test_the_most_liked_pass_adds_its_new_videos_after_the_relevance_ones():
    calls = {}
    liked = load_json("xiaomi-page2.json")
    options = Options(liked_per_query=16)
    out = match_product(PRODUCT, product_image(), deps(calls, liked_page=liked), options)
    relevance_ids = {v.aweme_id for v in parse_page(PAGE, "q")}
    liked_ids = {v.aweme_id for v in parse_page(liked, "q")}
    ids = [c["aweme_id"] for c in out["candidates"]]
    assert len(ids) == len(set(ids))
    assert set(ids) == relevance_ids | liked_ids
    # A video both passes found keeps the relevance pass's query; one only the liked pass found
    # keeps the first query that found it.
    by_id = {c["aweme_id"]: c for c in out["candidates"]}
    assert all(by_id[i]["query"] == "米家 感应夜灯3" for i in liked_ids)
    # The candidate shape the downloader validates is unchanged: no field names the pass.
    assert set(out["candidates"][0]) == {
        "aweme_id",
        "url",
        "cover_url",
        "desc",
        "duration_s",
        "likes",
        "author",
        "query",
        "score",
        "text_tier",
        "image_score",
        "matched_tokens",
    }


def test_a_video_both_passes_find_keeps_its_relevance_query_and_order(monkeypatch):
    page2 = load_json("xiaomi-page2.json")
    # The liked pass returns one page-2 video, then one the relevance pass already found.
    shared = PAGE["data"][4]
    liked = dict(page2, data=[page2["data"][0], shared])

    def search(query, per_query, duration, sort_type):
        return parse_page(liked if sort_type == MOST_LIKED else PAGE, f"{query}/{sort_type}")

    merged = []
    real_dedupe = pipeline.dedupe
    monkeypatch.setattr(pipeline, "dedupe", lambda vs: merged.extend(real_dedupe(vs)) or merged)
    d = deps({})
    d.search = search
    options = Options(queries=["q1", "q2"], brand_tokens=[], model_tokens=[], category_en="a lamp")
    out = match_product(PRODUCT, product_image(), d, options)

    by_id = {c["aweme_id"]: c for c in out["candidates"]}
    assert by_id[shared["aweme_info"]["aweme_id"]]["query"] == "q1/" + RELEVANCE
    # Search order: every relevance result before the first liked-only one.
    relevance = [v.aweme_id for v in parse_page(PAGE, "x")]
    assert [v.aweme_id for v in merged][: len(relevance)] == relevance
    assert merged[len(relevance)].query == "q1/" + MOST_LIKED


def test_the_most_liked_pass_is_skipped_when_its_count_is_zero():
    calls = {}
    match_product(PRODUCT, product_image(), deps(calls), Options(liked_per_query=0))
    assert [c[3] for c in calls["search"]] == [RELEVANCE, RELEVANCE]


def test_overrides_win_and_the_llm_is_skipped_when_all_four_are_given():
    calls = {}
    options = Options(queries=["q"], brand_tokens=["米家"], model_tokens=[], category_en="a lamp")
    out = match_product(PRODUCT, product_image(), deps(calls), options)
    assert "keywords" not in calls
    assert out["queries"] == ["q"]
    assert out["tokens"]["model"] == []
    assert calls["detect"] == ["a lamp"]


def test_one_missing_override_still_asks_the_llm_and_keeps_the_given_ones():
    calls = {}
    out = match_product(PRODUCT, product_image(), deps(calls), Options(queries=["q"]))
    assert len(calls["keywords"]) == 1
    assert out["queries"] == ["q"]
    assert out["tokens"]["brand"] == ["小米", "米家", "xiaomi", "mijia"]


def test_a_cover_that_fails_to_download_keeps_its_video_with_a_null_image():
    broken = PAGE["data"][1]["aweme_info"]["video"]["cover"]["url_list"][0]
    out = match_product(PRODUCT, product_image(), deps({}, broken_cover=broken), Options())
    broken_row = next(c for c in out["candidates"] if c["cover_url"] == broken)
    assert broken_row["image_score"] is None
    assert broken_row["score"] == 2.0
    assert broken_row["text_tier"] == 2
    tier2 = [c for c in out["candidates"] if c["text_tier"] == 2]
    assert tier2[-1] is broken_row


def test_weights_reach_the_ranking():
    flat = Options(weights=TierWeights(model=1.0, brand=1.0))
    out = match_product(PRODUCT, product_image(), deps({}), flat)
    text_hits = [c for c in out["candidates"] if c["text_tier"] > 0]
    scores = [c["image_score"] for c in text_hits]
    assert scores == sorted(scores, reverse=True)


def test_image_scores_take_the_best_crop_per_cover():
    def embed(images):
        return torch.tensor([im.getpixel((0, 0))[:2] for im in images], dtype=torch.float32)

    def solid(r, g):
        return Image.new("RGB", (2, 2), (r, g, 0))

    covers = [solid(1, 0), None, solid(0, 1)]
    crops = [solid(1, 0), solid(0, 1)]
    assert image_scores(covers, crops, embed) == [1.0, None, 1.0]
    assert image_scores([solid(1, 0)], [solid(0, 1)], embed) == [0.0]


def test_a_cosine_that_is_not_finite_is_a_missing_image():
    # MPS has returned NaN features; a NaN or infinite cosine is no score at all, not a number
    # the downloader would refuse.
    def embed(images):
        return torch.tensor(
            [
                [float("nan"), 0.0] if im.getpixel((0, 0))[0] == 9 else im.getpixel((0, 0))[:2]
                for im in images
            ],
            dtype=torch.float32,
        )

    def solid(r, g):
        return Image.new("RGB", (2, 2), (r, g, 0))

    assert image_scores([solid(9, 0), solid(1, 0)], [solid(1, 0)], embed) == [None, 1.0]


def test_a_cosine_that_is_not_finite_is_logged(caplog):
    # Dropped silently, it would look like covers that failed to load.
    def embed(images):
        return torch.tensor(
            [[float("nan"), 0.0] if im.getpixel((0, 0))[0] == 9 else [1.0, 0.0] for im in images],
            dtype=torch.float32,
        )

    cover = Image.new("RGB", (2, 2), (1, 0, 0))
    with caplog.at_level("WARNING", logger="product_match.rank"):
        image_scores([cover, cover], [Image.new("RGB", (2, 2), (9, 0, 0))], embed)
    assert any(
        "2 of 2" in r.getMessage() and "not finite" in r.getMessage() for r in caplog.records
    )
