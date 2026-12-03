"""The words the voice never says: what it reads instead, and what it leaves alone."""

import unicodedata

import pytest

from localization.text.unvoiced import voiced_text


@pytest.mark.parametrize(
    ("line", "read"),
    [
        ("Vậy mà cô ấy bày mưu giết tôi.", "Vậy mà cô ấy bày mưu, tôi."),
        ("Cô tưởng giết người dễ lắm à?", "Cô tưởng, người dễ lắm à?"),
        ("Giết nó đi!", "nó đi!"),
        ("bày mưu giết.", "bày mưu."),
        ("Tao sẽ giết, giết hết!", "Tao sẽ, hết!"),
        ("chém giết", "chém"),
        ("GIẾT chúng nó", "chúng nó"),
    ],
)
def test_the_word_is_left_out_and_a_pause_stands_in_its_place(line: str, read: str) -> None:
    assert voiced_text(line) == read


def test_a_line_of_only_unvoiced_words_has_nothing_left_to_say() -> None:
    assert voiced_text("Giết!") == ""
    assert voiced_text("giết, giết") == ""


def test_a_line_without_the_word_is_returned_as_it_is() -> None:
    line = "Xin chào  các bạn ,"
    assert voiced_text(line) is line


def test_decomposed_accents_are_matched_as_well() -> None:
    assert voiced_text(unicodedata.normalize("NFD", "bày mưu giết tôi")) == "bày mưu, tôi"


@pytest.mark.parametrize("line", ["giếtt", "agiết", "giet tôi", "giếng nước"])
def test_only_the_whole_word_is_matched(line: str) -> None:
    assert voiced_text(line) == line
