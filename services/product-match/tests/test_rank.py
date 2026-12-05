import pytest

from product_match.rank import TierWeights, rank


def cand(aweme_id: str, tier: int, image: float | None) -> dict:
    return {"aweme_id": aweme_id, "text_tier": tier, "image_score": image}


def order(candidates: list[dict], weights: TierWeights | None = None) -> list[str]:
    return [c["aweme_id"] for c in rank(candidates, weights or TierWeights())]


def test_text_tier_comes_before_the_image_with_default_weights():
    ranked = order([cand("none", 0, 0.95), cand("brand", 1, 0.90), cand("model", 2, 0.10)])
    assert ranked == ["model", "brand", "none"]


def test_model_tier_outranks_brand_tier_even_with_a_worse_image():
    assert order([cand("brand", 1, 0.99), cand("model", 2, 0.01)]) == ["model", "brand"]


def test_image_orders_videos_within_a_tier():
    ranked = order([cand("a", 1, 0.30), cand("b", 1, 0.80), cand("c", 1, 0.55)])
    assert ranked == ["b", "c", "a"]


def test_missing_image_goes_last_in_its_tier_but_keeps_its_tier():
    ranked = order([cand("t1", 1, 0.90), cand("t2-null", 2, None), cand("t2", 2, 0.05)])
    assert ranked == ["t2", "t2-null", "t1"]


def test_missing_image_is_never_dropped():
    assert order([cand("a", 0, None), cand("b", 0, None)]) == ["a", "b"]


def test_ties_keep_search_order():
    assert order([cand("first", 1, 0.5), cand("second", 1, 0.5)]) == ["first", "second"]


def test_score_is_tier_weight_plus_image():
    ranked = rank([cand("a", 2, 0.25)], TierWeights())
    assert ranked[0]["score"] == pytest.approx(2.25)


def test_weights_are_configurable_brand_only_lets_the_image_decide_among_text_hits():
    # The brand-only variant from the phase-1 review: a caption naming the model counts
    # no more than one naming the brand, so the image breaks the tie.
    weights = TierWeights(model=1.0, brand=1.0)
    ranked = order([cand("model", 2, 0.40), cand("brand", 1, 0.70), cand("none", 0, 0.99)], weights)
    assert ranked == ["brand", "model", "none"]


def test_soft_weights_let_a_strong_image_beat_a_text_hit():
    weights = TierWeights(model=0.2, brand=0.1)
    assert order([cand("brand", 1, 0.40), cand("none", 0, 0.90)], weights) == ["none", "brand"]


def test_rank_does_not_mutate_its_input():
    items = [cand("a", 1, 0.5)]
    rank(items, TierWeights())
    assert "score" not in items[0]


def test_missing_image_sorts_after_an_equal_score_with_an_image():
    # Same ranking value (tier 2 + 0.0): the one with an image comes first, whatever the order.
    assert order([cand("null", 2, None), cand("zero", 2, 0.0)]) == ["zero", "null"]


def test_a_failed_cover_scores_its_text_weight():
    ranked = rank([cand("b", 1, None)], TierWeights())
    assert ranked[0]["score"] == 1.0
    assert ranked[0]["image_score"] is None


def test_a_negative_cosine_never_drops_a_video_below_a_lower_tier():
    assert order([cand("none", 0, 0.9), cand("brand", 1, -0.2)]) == ["brand", "none"]


def test_a_negative_cosine_still_ranks_above_a_missing_image_in_its_tier():
    assert order([cand("null", 1, None), cand("neg", 1, -0.2)]) == ["neg", "null"]


def test_a_perfect_image_does_not_tie_a_lower_tier_with_a_higher_one():
    assert order([cand("brand", 1, 1.0), cand("model", 2, 0.0)]) == ["model", "brand"]


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_a_cosine_that_is_not_finite_counts_as_a_missing_image(bad):
    ranked = rank([cand("bad", 1, bad), cand("ok", 1, 0.1), cand("null", 1, None)], TierWeights())
    assert [c["aweme_id"] for c in ranked] == ["ok", "bad", "null"]
    bad_row = ranked[1]
    assert bad_row["image_score"] is None
    assert bad_row["score"] == 1.0
