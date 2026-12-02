"""A song keeps its singing straight through: its sung lines are one span of original vocals,
and its short last line, too short to be asked about, is sung with it."""

from types import SimpleNamespace

from localization.activities.assemble_audio import join_kept
from localization.activities.detect_singing import short_lines_of_songs


def seg(id, start, end):
    return SimpleNamespace(id=id, start_ms=start, end_ms=end)


def test_sung_spans_a_short_gap_apart_play_as_one() -> None:
    assert join_kept([(0, 4000), (4600, 8000), (12_000, 13_000)], []) == [
        (0, 8000),
        (12_000, 13_000),
    ]


def test_a_dubbed_line_in_the_gap_keeps_the_spans_apart() -> None:
    assert join_kept([(0, 4000), (4600, 8000)], [(4100, 1.0)]) == [(0, 4000), (4600, 8000)]


SONG = [seg(1, 0, 3000), seg(2, 3000, 6000), seg(3, 6000, 9000)]


def test_the_short_last_lines_of_a_song_are_sung() -> None:
    segments = [*SONG, seg(4, 9400, 11_100), seg(5, 11_200, 11_900), seg(6, 17_000, 18_000)]
    assert short_lines_of_songs(segments, {1, 2, 3}) == {4, 5}


def test_a_long_line_next_to_a_song_is_left_to_the_model() -> None:
    assert short_lines_of_songs([*SONG, seg(4, 9100, 12_000)], {1, 2, 3}) == set()


def test_a_line_spoken_next_to_a_lone_sung_line_stays_speech() -> None:
    # One sung line on its own is often speech over music: it makes no song.
    assert short_lines_of_songs([seg(1, 0, 4000), seg(2, 4200, 5000)], {1}) == set()
