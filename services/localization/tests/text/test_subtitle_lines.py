"""What counts as one subtitle line read twice. Lines are the hand-labelled ones of video
7404760082623319347."""

import json
from pathlib import Path

import pytest

from localization.text.subtitle_lines import plain, repeats, same_line

LABELS = json.loads(
    (
        Path(__file__).parent.parent / "fixtures/sub_track_7404760082623319347/labels_0_25s.json"
    ).read_text()
)["lines"]
TEXTS = [line["text_zh"] for line in LABELS]


def test_plain_drops_spacing_punctuation_and_width_variants() -> None:
    assert plain("真没想到！ ") == plain("真没想到")
    assert plain("ＡＢＣ 12") == "abc12"
    assert plain("，。 ") == ""


def test_the_same_text_read_twice_is_one_line_whatever_the_punctuation() -> None:
    assert same_line("我家孩子最爱吃的港式叉烧肉", "我家孩子最爱吃的港式叉烧肉。")


def test_a_line_typed_out_is_the_line_it_grows_into() -> None:
    assert same_line("我家孩子最爱", "我家孩子最爱吃的港式叉烧肉")
    assert same_line("我家孩子最爱吃的港式叉烧肉", "我家孩子最爱")


def test_one_wrong_character_in_a_long_line_is_still_that_line() -> None:
    # The model read 的 for 了 in "孩子吃了也更加的放心".
    assert same_line("孩子吃了也更加的放心", "孩子吃的也更加的放心")


def test_a_short_line_is_not_matched_by_similarity() -> None:
    assert not same_line("真没想到", "没想到吧")


def test_a_one_character_start_is_no_prefix() -> None:
    assert not same_line("我", "我家孩子最爱吃的港式叉烧肉")


def test_empty_text_is_never_a_line() -> None:
    assert not same_line("", "")
    assert not same_line("，", "真没想到")


@pytest.mark.parametrize("index", range(len(TEXTS) - 1))
def test_neighbouring_lines_of_the_video_are_different_lines(index: int) -> None:
    assert not same_line(TEXTS[index], TEXTS[index + 1])


def test_repeats_uses_the_ratio_it_is_given() -> None:
    # 5 of 7 characters agree: alike at 0.6, not at 0.9.
    assert repeats("原来在家也能做", ["原来在家也不做"], 0.6)
    assert not repeats("原来在家也能做", ["原来在家也不做"], 0.95)
    assert not repeats("原来在家也能做", [], 0.1)
