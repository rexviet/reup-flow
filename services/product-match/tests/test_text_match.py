from product_match.text_match import Tokens, clean_tokens, match, normalize

from .support import load_page

XIAOMI = clean_tokens(brand=["xiaomi", "小米", "米家", "mijia"], model=["nightlight3", "夜灯3"])
# Phase 1's approved labels for the Xiaomi Night Light 3 search, page 1 (1-based).
XIAOMI_PAGE1_TRUTH = {2, 3, 6, 8, 11, 12}


def test_normalize_lowercases_and_removes_all_whitespace():
    assert normalize("  JisuLife  Life 7\n mini ") == "jisulifelife7mini"
    assert normalize("米家 夜灯\t3") == "米家夜灯3"


def test_normalize_folds_full_width_characters():
    assert normalize("Ｌｉｆｅ７") == "life7"


def test_clean_tokens_drops_tokens_that_would_match_almost_any_caption():
    tokens = clean_tokens(brand=["Deli", "得", " "], model=["3", "045", "a", "BFM 045KN"])
    assert tokens.brand == ("deli",)
    assert tokens.model == ("bfm045kn",)


def test_clean_tokens_drops_a_model_token_that_is_only_a_brand():
    tokens = clean_tokens(brand=["JisuLife", "几素"], model=["jisu life", "Life7"])
    assert tokens.model == ("life7",)


def test_clean_tokens_dedupes_after_normalizing():
    tokens = clean_tokens(brand=["Mi Jia", "mijia", "米家"], model=[])
    assert tokens.brand == ("mijia", "米家")


def test_model_token_gives_tier_2_brand_only_tier_1_nothing_tier_0():
    tokens = Tokens(brand=("jisulife", "几素"), model=("life7",))
    assert match("几素 Life 7 手持风扇", tokens).tier == 2
    assert match("几素手持风扇", tokens).tier == 1
    assert match("手持小风扇推荐", tokens).tier == 0


def test_matched_tokens_lists_every_token_found():
    tokens = Tokens(brand=("jisulife", "几素"), model=("life7",))
    result = match("几素life7 JisuLife", tokens)
    assert result.matched_tokens == ["life7", "jisulife", "几素"]


def test_tiers_on_the_real_xiaomi_captions_pick_exactly_the_labelled_videos():
    videos = load_page("xiaomi-page1.json")
    tier2 = {n for n, v in enumerate(videos, 1) if match(v["desc"], XIAOMI).tier == 2}
    assert tier2 == XIAOMI_PAGE1_TRUTH
    # Another Mijia lamp (bedside lamp 3) is brand-only, not the model.
    assert match(videos[0]["desc"], XIAOMI).tier == 1


def test_empty_tokens_give_tier_0():
    assert match("米家夜灯3", Tokens(brand=(), model=())).tier == 0


def test_short_latin_tokens_are_dropped_they_match_inside_words():
    # `mi` (Xiaomi) would match `mini` and `#minimalist`.
    assert clean_tokens(brand=["Mi", "米家"], model=["L7"]).brand == ("米家",)
    assert clean_tokens(brand=["米家"], model=["L7", "灯3"]).model == ("灯3",)


def test_a_model_token_inside_a_brand_token_is_dropped():
    # `life` is in `jisulife`: every brand caption would reach tier 2.
    tokens = clean_tokens(brand=["JisuLife"], model=["life", "life7"])
    assert tokens.model == ("life7",)


def test_tokens_without_letters_are_dropped():
    assert clean_tokens(brand=["deli"], model=["3.0", "1-2", "BFM-045KN"]).model == ("bfm-045kn",)


def test_zero_width_characters_do_not_break_a_match():
    tokens = Tokens(brand=(), model=("life7",))
    assert match("几素life\u200b7", tokens).tier == 2
