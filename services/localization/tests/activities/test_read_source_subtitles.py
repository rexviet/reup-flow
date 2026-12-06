"""Every burned-in subtitle line is read from the whole video, with the time it shows.

The truth is the hand-labelled 0-25 s of video 7404760082623319347; the replay answers are
what the vision model really said for that video (fixtures/sub_track_7404760082623319347).
"""

import json
from pathlib import Path

import pytest
from temporalio.testing import ActivityEnvironment

from localization.activities import read_source_subtitles as module
from localization.activities.persist import put_json
from localization.activities.read_source_subtitles import (
    ReadSourceSubtitlesActivity,
    coarse_times,
    read_lines,
)
from localization.contracts import BBox, SubtitleCue, SubtitleDocument, SubtitleTrack
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.contracts.source_subtitles import SourceSubtitleTrack
from localization.storage.object_store import source_video_key, work_key
from tests.support.inputs import make_input

FIXTURES = Path(__file__).parent.parent / "fixtures/sub_track_7404760082623319347"
LABELS = json.loads((FIXTURES / "labels_0_25s.json").read_text())["lines"]
RAW = json.loads((FIXTURES / "raw_ocr_2fps.json").read_text())
TOLERANCE_MS = 250
LABELLED_UNTIL_MS = 25_000

SPEC = make_input("7404760082623319347")
SUBTITLE_KEY = work_key(SPEC.aweme_id, 0, "subtitles.json")
BAND = BBox(x=72, y=1316, w=908, h=96)


def labelled_text_at(time_ms: int, lines=LABELS) -> str:
    for line in lines:
        end = line["end_ms"] if line["end_ms"] is not None else 10**9
        if line["start_ms"] <= time_ms < end:
            return line["text_zh"]
    return ""


def truth_reader(lines=LABELS, drop: frozenset[int] = frozenset()):
    """A reader that sees exactly what the hand labels say is on screen; `drop` are the times it
    reads as no subtitle (a frame the model missed). Records every time it is asked."""
    asked: list[list[int]] = []

    async def read(times):
        asked.append(list(times))
        return {t: "" if t in drop else labelled_text_at(t, lines) for t in times}

    return read, asked


def replay_reader():
    """Answers what the model answered in the real run: a time never read then is an error,
    so the reader must ask for the same frames."""
    said = {r["time_ms"]: r["text"] for r in RAW["readings"]}
    asked: list[list[int]] = []

    async def read(times):
        asked.append(list(times))
        return {t: said[t] for t in times}

    return read, asked


def assert_matches_labels(lines) -> None:
    inside = [line for line in lines if line.start_ms < LABELLED_UNTIL_MS]
    assert [line.text_zh for line in inside] == [label["text_zh"] for label in LABELS]
    for line, label in zip(inside, LABELS, strict=True):
        assert abs(line.start_ms - label["start_ms"]) <= TOLERANCE_MS, label
        if label["end_ms"] is not None:
            assert abs(line.end_ms - label["end_ms"]) <= TOLERANCE_MS, label


# --- the lines of the video ----------------------------------------------------------------


def test_the_coarse_grid_is_two_readings_a_second_inside_the_video() -> None:
    assert coarse_times(2000) == [0, 500, 1000, 1500]
    assert coarse_times(2001)[-1] == 2000
    assert coarse_times(0) == [0]


async def test_the_real_readings_give_every_hand_labelled_line_at_the_labelled_time() -> None:
    read, _ = replay_reader()
    lines = await read_lines(read, RAW["duration_ms"])
    assert_matches_labels(lines)


async def test_the_real_video_is_one_ordered_track_that_ends_inside_the_video() -> None:
    read, _ = replay_reader()
    lines = await read_lines(read, RAW["duration_ms"])
    track = SourceSubtitleTrack(subtitle_key=SUBTITLE_KEY, lines=tuple(lines))  # validates order
    assert len(track.lines) == 64
    assert track.lines[-1].end_ms <= RAW["duration_ms"]
    assert all(line.end_ms - line.start_ms >= module.MIN_LINE_MS for line in track.lines)


async def test_edges_are_read_at_half_second_steps_then_halved_twice() -> None:
    read, asked = truth_reader()
    await read_lines(read, 26_000)
    assert asked[0] == coarse_times(26_000)
    assert len(asked) == 1 + module.REFINE_PASSES
    # Each pass reads strictly between times already read, so the edge narrows.
    for later in asked[1:]:
        assert all(t % module.COARSE_INTERVAL_MS != 0 for t in later)


async def test_the_edge_between_two_lines_that_follow_each_other_is_one_time() -> None:
    read, _ = truth_reader()
    lines = await read_lines(read, 26_000)
    assert lines[1].start_ms == lines[0].end_ms


async def test_a_pause_between_lines_is_kept() -> None:
    paused = [
        {"id": 0, "start_ms": 500, "end_ms": 2000, "text_zh": "第一句话是这样的"},
        {"id": 1, "start_ms": 3500, "end_ms": 5000, "text_zh": "后面还有别的内容吗"},
    ]
    read, _ = truth_reader(paused)
    lines = await read_lines(read, 6000)
    assert lines[1].start_ms - lines[0].end_ms >= 1000


async def test_a_frame_the_model_missed_inside_a_line_does_not_split_it() -> None:
    # 2000 ms is inside line 1 (1100-3800); the model read nothing there.
    read, _ = truth_reader(drop=frozenset({2000}))
    lines = await read_lines(read, 26_000)
    assert_matches_labels(lines)


async def test_a_flicker_of_one_half_second_reading_is_not_a_line() -> None:
    flicker = [
        {"id": 0, "start_ms": 0, "end_ms": 2000, "text_zh": "第一句话是这样的"},
        {"id": 1, "start_ms": 2000, "end_ms": 2100, "text_zh": "闪了一下就没有了"},
        {"id": 2, "start_ms": 2100, "end_ms": 4000, "text_zh": "后面还有别的内容吗"},
    ]
    read, _ = truth_reader(flicker)
    lines = await read_lines(read, 4000)
    assert [line.text_zh for line in lines] == ["第一句话是这样的", "后面还有别的内容吗"]


async def test_a_flicker_inside_one_line_leaves_that_one_line() -> None:
    flicker = [
        {"id": 0, "start_ms": 0, "end_ms": 2000, "text_zh": "同一句话在这里"},
        {"id": 1, "start_ms": 2000, "end_ms": 2100, "text_zh": "闪了一下就没有了"},
        {"id": 2, "start_ms": 2100, "end_ms": 4000, "text_zh": "同一句话在这里"},
    ]
    read, _ = truth_reader(flicker)
    lines = await read_lines(read, 4000)
    assert [line.text_zh for line in lines] == ["同一句话在这里"]
    assert lines[0].end_ms >= 3800


async def test_a_typed_out_line_is_one_line_with_its_complete_text() -> None:
    typed = {500: "我家孩子", 1000: "我家孩子最爱吃", 1500: "我家孩子最爱吃的港式叉烧肉"}

    async def read(times):
        return {
            t: typed.get(t, typed[max(k for k in typed if k <= t)] if t >= 500 else "")
            for t in times
        }

    lines = await read_lines(read, 3000)
    assert [line.text_zh for line in lines] == ["我家孩子最爱吃的港式叉烧肉"]


async def test_a_video_with_no_subtitle_has_no_lines() -> None:
    read, asked = truth_reader([])
    assert await read_lines(read, 5000) == []
    assert len(asked) == 1  # nothing to narrow


async def test_a_line_that_runs_to_the_end_of_the_video_ends_there() -> None:
    read, _ = truth_reader(
        [{"id": 0, "start_ms": 1000, "end_ms": None, "text_zh": "一直到最后一刻"}]
    )
    lines = await read_lines(read, 4200)
    assert abs(lines[0].start_ms - 1000) <= TOLERANCE_MS
    assert lines[0].end_ms == 4200


# --- the activity --------------------------------------------------------------------------


class Reader:
    """Reads the hand-labelled truth off a "frame" that is just its own time."""

    model_id = "vision-model"

    def __init__(self) -> None:
        self.requests: list[list[int]] = []

    async def read_subtitles(self, samples):
        self.requests.append([t for t, _ in samples])
        assert 1 <= len(samples) <= 8
        return SubtitleReadings(
            readings=tuple(SubtitleReading(time_ms=t, text=labelled_text_at(t)) for t, _ in samples)
        )


def put_subtitle_document(store, region) -> None:
    put_json(
        store,
        SUBTITLE_KEY,
        SubtitleDocument(
            width=1080,
            height=1920,
            region=region,
            cues=(SubtitleCue(start_ms=0, end_ms=8000),) if region else (),
            duration_ms=8000,
        ),
    )
    store.put_bytes(source_video_key(SPEC), b"source video")


@pytest.fixture
def frames(monkeypatch):
    def frame(video, time_ms, output, band=None):
        frame.bands.append(band)
        return str(time_ms).encode()

    frame.bands = []
    monkeypatch.setattr(module, "source_frame", frame)
    return frame


async def test_the_activity_stores_the_lines_beside_the_subtitle_document(
    review_store, frames
) -> None:
    put_subtitle_document(review_store, BAND)
    reader = Reader()
    activity = ReadSourceSubtitlesActivity(review_store, reader)
    track = SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=BAND)
    ref = await ActivityEnvironment().run(activity.read_source_subtitles, SPEC, track)
    stored = SourceSubtitleTrack.model_validate_json(
        review_store.get_bytes(ref.key, produced_by="test")
    )
    assert ref.key == work_key(SPEC.aweme_id, 0, "source-subtitles.json")
    assert ref.line_count == len(stored.lines) == 5
    assert stored.subtitle_key == SUBTITLE_KEY
    assert [line.text_zh for line in stored.lines] == [label["text_zh"] for label in LABELS[:5]]
    # The strip read is the detected band, padded, in every frame.
    assert set(frames.bands) == {(1316 - 48, 96 + 96)}
    assert all(len(r) <= 8 for r in reader.requests)


async def test_an_identical_second_run_asks_the_model_nothing(review_store, frames) -> None:
    put_subtitle_document(review_store, BAND)
    reader = Reader()
    activity = ReadSourceSubtitlesActivity(review_store, reader)
    track = SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=BAND)
    env = ActivityEnvironment()
    first = await env.run(activity.read_source_subtitles, SPEC, track)
    asked = len(reader.requests)
    assert asked > 0
    again = await env.run(activity.read_source_subtitles, SPEC, track)
    assert again == first
    assert len(reader.requests) == asked


async def test_no_detected_band_means_no_lines_and_no_model_call(review_store, frames) -> None:
    put_subtitle_document(review_store, None)
    reader = Reader()
    activity = ReadSourceSubtitlesActivity(review_store, reader)
    track = SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=None)
    ref = await ActivityEnvironment().run(activity.read_source_subtitles, SPEC, track)
    assert ref.line_count == 0
    assert reader.requests == []
    assert frames.bands == []
    stored = SourceSubtitleTrack.model_validate_json(
        review_store.get_bytes(ref.key, produced_by="test")
    )
    assert stored.lines == () and stored.subtitle_key == SUBTITLE_KEY
