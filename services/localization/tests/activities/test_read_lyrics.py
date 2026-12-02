"""A song's on-screen lyrics become its sung segments: read around every song the singing
check found, for as long as they show, and put in place of the sung segments heard."""

import pytest
from temporalio.testing import ActivityEnvironment

from localization.activities import read_lyrics as module
from localization.activities.ffmpeg import VideoInfo
from localization.activities.localizer_ports import read_transcript_document
from localization.activities.read_lyrics import (
    CHUNK_MS,
    ReadLyricsActivity,
    readings_in_order,
    songs,
    with_lyrics,
)
from localization.contracts import SttSegment, Transcript, TranscriptDocument
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.storage.object_store import work_key
from tests.support.inputs import make_input

SPEC = make_input()
TRANSCRIPT_KEY = work_key(SPEC.aweme_id, 0, "transcript.json")


def seg(i, start, end, text="说话", kind="speech") -> SttSegment:
    return SttSegment(id=i, start_ms=start, end_ms=end, text=text, kind=kind)


def sung(i, start, end, text="唱歌") -> SttSegment:
    return seg(i, start, end, text, kind="singing")


# --- the songs ---------------------------------------------------------------------------


def test_a_song_is_a_run_of_sung_segments_close_together() -> None:
    segments = [
        seg(0, 0, 2000),
        sung(1, 3000, 5000),
        sung(2, 9000, 11_000),
        seg(3, 12_000, 13_000),
        sung(4, 30_000, 32_000),
    ]
    assert songs(segments) == [(3000, 11_000), (30_000, 32_000)]


def test_a_video_without_singing_has_no_song() -> None:
    assert songs([seg(0, 0, 2000), seg(1, 3000, 5000)]) == []


# --- the lyrics in place of what was heard ----------------------------------------------


def test_lyrics_replace_the_sung_segments_and_a_lyric_heard_as_speech() -> None:
    segments = [
        seg(0, 0, 3000, "主持人说话"),
        # The first lyric heard, but taken for speech.
        seg(1, 5100, 6400, "迎万里风霜"),
        # Three lyrics heard as one.
        sung(2, 8700, 14_400, "也簪花倚一窗月光谁说温柔就该退让"),
    ]
    lines = [
        (5000, 9000, "我提剑 迎万里风霜"),
        (9000, 13_000, "也簪花 倚一窗月光"),
        (13_000, 17_000, "谁说温柔 就该退让"),
        # Never heard at all.
        (17_000, 21_000, "我偏以此身 护一寸春光"),
    ]
    result = with_lyrics(segments, lines, "zh")
    assert [(s.id, s.start_ms, s.end_ms, s.text, s.kind, s.source) for s in result] == [
        (0, 0, 3000, "主持人说话", "speech", "speech"),
        (1, 5000, 9000, "我提剑 迎万里风霜", "singing", "subtitle"),
        (2, 9000, 13_000, "也簪花 倚一窗月光", "singing", "subtitle"),
        (3, 13_000, 17_000, "谁说温柔 就该退让", "singing", "subtitle"),
        (4, 17_000, 21_000, "我偏以此身 护一寸春光", "singing", "subtitle"),
    ]


def test_a_character_talking_over_the_song_stays_and_the_lyric_shows_around_it() -> None:
    segments = [sung(0, 0, 4000, "我提剑"), seg(1, 5000, 6500, "很像那个人呢")]
    lines = [(0, 4000, "我提剑 迎万里风霜"), (4000, 9000, "也簪花 倚一窗月光")]
    result = with_lyrics(segments, lines, "zh")
    assert [(s.start_ms, s.end_ms, s.text, s.kind) for s in result] == [
        (0, 4000, "我提剑 迎万里风霜", "singing"),
        (4000, 5000, "也簪花 倚一窗月光", "singing"),
        (5000, 6500, "很像那个人呢", "speech"),
        (6500, 9000, "也簪花 倚一窗月光", "singing"),
    ]


def test_a_sliver_of_lyric_beside_a_spoken_line_is_not_shown() -> None:
    segments = [seg(0, 400, 4000, "主持人说话")]
    result = with_lyrics(segments, [(0, 4300, "剑归鞘 月满窗")], "zh")
    assert [s.text for s in result] == ["主持人说话"]


def test_a_chunk_not_followed_by_a_read_one_ends_its_lyric() -> None:
    read = {
        0: SubtitleReadings(readings=(SubtitleReading(time_ms=3750, text="剑归鞘"),)),
        5: SubtitleReadings(readings=(SubtitleReading(time_ms=20_250, text="剑归鞘"),)),
    }
    times = [(r.time_ms, r.text) for r in readings_in_order(read, 60_000)]
    assert times == [(3750, "剑归鞘"), (4250, ""), (20_250, "剑归鞘"), (24_250, "")]


# --- the activity ------------------------------------------------------------------------


class Reader:
    model_id = "vision-model"

    def __init__(self, lyric_at) -> None:
        self.calls: list[list[int]] = []
        self._lyric_at = lyric_at

    async def read_lyrics(self, samples):
        self.calls.append([t for t, _ in samples])
        return SubtitleReadings(
            readings=tuple(SubtitleReading(time_ms=t, text=self._lyric_at(t)) for t, _ in samples)
        )


@pytest.fixture
def video(monkeypatch):
    bands = []

    def frame(path, time_ms, output, band=None):
        assert path.read_bytes() == b"source video"
        bands.append(band)
        return b"frame"

    monkeypatch.setattr(module, "source_frame", frame)
    monkeypatch.setattr(
        module,
        "probe_video",
        lambda path: VideoInfo(
            width=1920, height=1080, fps=30, duration_ms=120_000, has_audio=True
        ),
    )
    return bands


def put_transcript(store, segments) -> None:
    doc = TranscriptDocument(language="zh", duration_ms=120_000, segments=segments, words=())
    store.put_bytes(TRANSCRIPT_KEY, doc.model_dump_json().encode())
    store.put_bytes(SPEC.video_key, b"source video")


def run(store, reader):
    return ActivityEnvironment().run(
        ReadLyricsActivity(store, reader).read_lyrics,
        SPEC,
        Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=3),
    )


def nova_song(t: int) -> str:
    """Lyrics from 38 s to 70 s, past the sung segments heard (40-48 s)."""
    if 38_000 <= t < 54_000:
        return "我提剑 迎万里风霜"
    if 54_000 <= t < 70_000:
        return "也簪花 倚一窗月光"
    return ""


async def test_a_songs_lyrics_are_read_as_long_as_they_show(review_store, video) -> None:
    put_transcript(
        review_store,
        (seg(0, 10_000, 12_000, "开场"), sung(1, 40_000, 48_000, "我提剑"), seg(2, 90_000, 92_000)),
    )
    reader = Reader(nova_song)
    result = await run(review_store, reader)
    doc = read_transcript_document(review_store, result.transcript_key)
    assert [(s.start_ms, s.end_ms, s.text, s.kind) for s in doc.segments] == [
        (10_000, 12_000, "开场", "speech"),
        (38_250, 54_250, "我提剑 迎万里风霜", "singing"),
        (54_250, 70_250, "也簪花 倚一窗月光", "singing"),
        (90_000, 92_000, "说话", "speech"),
    ]
    read = sorted({t // CHUNK_MS for call in reader.calls for t in call})
    # 36-52 s at once, then one chunk either side until a chunk shows no lyric.
    assert read == list(range(8, 19))
    # Eight frames to a request, the lower 40 % of the frame.
    assert all(len(call) == 8 for call in reader.calls)
    assert set(video) == {(648, 432)}
    # The transcript as heard is kept.
    assert len(read_transcript_document(review_store, TRANSCRIPT_KEY).segments) == 3


async def test_each_chunk_is_read_once(review_store, video) -> None:
    put_transcript(review_store, (sung(0, 40_000, 48_000, "我提剑"),))
    await run(review_store, Reader(nova_song))
    again = Reader(nova_song)
    await run(review_store, again)
    assert again.calls == []


async def test_a_video_without_a_song_is_not_read(review_store, video) -> None:
    put_transcript(review_store, (seg(0, 0, 2000),))
    reader = Reader(nova_song)
    result = await run(review_store, reader)
    assert result.transcript_key == TRANSCRIPT_KEY
    assert reader.calls == []


async def test_a_song_without_lyrics_on_screen_keeps_its_transcript(review_store, video) -> None:
    put_transcript(review_store, (sung(0, 40_000, 48_000),))
    result = await run(review_store, Reader(lambda t: ""))
    assert result.transcript_key == TRANSCRIPT_KEY
