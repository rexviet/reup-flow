import subprocess
from types import SimpleNamespace

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities import complete_transcript as complete_module
from localization.activities import source_evidence as module
from localization.activities.complete_transcript import CompleteTranscriptActivity
from localization.activities.source_evidence import SourceEvidenceActivity, sample_times
from localization.agents.localizer import LocalizerDeps
from localization.contracts import (
    BBox,
    SttSegment,
    SubtitleDocument,
    SubtitleTrack,
    Transcript,
    TranscriptDocument,
)
from localization.contracts.review_project import SourceSnapshot
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.providers.errors import PermanentProviderError, TransientProviderError
from tests.support.inputs import make_input


@pytest.fixture
def video_with_audio_tail(tmp_path):
    video = tmp_path / "audio-tail.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=64x48:rate=25:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1.05",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            str(video),
        ],
        check=True,
        capture_output=True,
    )
    return video


@pytest.mark.parametrize("band", [None, (8, 32)])
def test_final_sample_uses_last_decodable_frame_when_audio_outlasts_video(
    video_with_audio_tail, tmp_path, band
):
    output = tmp_path / "frame.jpg"
    # The last frame is at 960 ms; seeking to 990 ms succeeds but emits no JPEG.
    expected = module.source_frame(video_with_audio_tail, 950, output, band)
    actual = module.source_frame(video_with_audio_tail, 990, output, band)
    assert actual == expected
    assert actual.startswith(b"\xff\xd8")
    assert not output.exists()


def test_missing_frame_outside_video_is_not_replaced_with_an_unrelated_frame(
    video_with_audio_tail, tmp_path
):
    output = tmp_path / "frame.jpg"
    with pytest.raises(PermanentProviderError, match="no video frame at 1500 ms"):
        module.source_frame(video_with_audio_tail, 1500, output)
    assert not output.exists()


@pytest.mark.parametrize("start,end", [(0, 1), (100, 122), (24442, 29642), (0, 60000)])
def test_samples_are_ordered_bounded_and_span_the_whole_line(start, end):
    times = sample_times(start, end)
    assert 1 <= len(times) <= 8
    assert list(times) == sorted(set(times))
    assert times[0] <= start + 200 and times[-1] >= end - 1
    assert all(start - 200 <= time <= end + 600 for time in times)


# Speech spans from real transcripts and when their burned-in subtitle was on screen
# (checked frame by frame): the subtitle starts after the words and outlasts them.
@pytest.mark.parametrize(
    "start,end,shown_from,shown_to",
    [
        (32594, 32994, 32840, 33340),  # 可以: one middle frame (32794) was before it
        (7034, 7374, 7280, 8030),  # 有鸡
        (212314, 212634, 212810, 214060),  # 好吧 词曲人能写我名字吗
        (30170, 31410, 30670, 31170),  # 这么认真: two end frames straddled it
    ],
)
def test_a_subtitle_that_lags_the_speech_is_still_sampled(start, end, shown_from, shown_to):
    times = sample_times(start, end)
    assert any(shown_from <= time <= shown_to for time in times)


def test_samples_stay_inside_a_video_of_known_length():
    times = sample_times(9500, 9900, video_duration_ms=10000)
    assert times[-1] == 9999 and len(times) <= 8


async def test_a_trailing_sample_past_the_end_of_the_video_is_dropped(review_store, monkeypatch):
    class Reader:
        model_id = "vision-model"
        seen = []

        async def read_subtitles(self, samples):
            self.seen = [time for time, _ in samples]
            return SubtitleReadings(readings=(SubtitleReading(time_ms=samples[0][0], text="完"),))

    def frame(_video, time_ms, *_):
        if time_ms > 1000:
            raise PermanentProviderError(f"source frame: no video frame at {time_ms} ms")
        return b"frame"

    deps = LocalizerDeps(
        aweme_id="7001",
        workflow_id="source-tail",
        channel_id="chan_1",
        transcript_key="work/7001/g2/r0/transcript.json",
        subtitle_key="work/7001/g2/r0/subtitles.json",
        source_video_key="work/7001/g2/r0/source.mp4",
        syllables_per_sec=4,
        segment_count=1,
        contextual=True,
    )
    review_store.put_bytes(deps.source_video_key, b"source")
    monkeypatch.setattr(
        module,
        "read_transcript_document",
        lambda *_: SimpleNamespace(segments=[SimpleNamespace(id=0, start_ms=500, end_ms=1000)]),
    )
    monkeypatch.setattr(module, "read_subtitle_document", lambda *_: SimpleNamespace(region=None))
    monkeypatch.setattr(module, "source_frame", frame)
    reader = Reader()
    result = await ActivityEnvironment().run(
        SourceEvidenceActivity(review_store, reader).collect, deps
    )
    assert [r.text for r in result.evidence[0].readings] == ["完"]
    assert reader.seen and max(reader.seen) <= 1000


async def test_evidence_is_generation_scoped_cached_and_keeps_multiple_source_lines(
    review_store, monkeypatch
):
    class Reader:
        model_id = "vision-model"
        calls = 0

        async def read_subtitles(self, samples):
            self.calls += 1
            return SubtitleReadings(
                readings=tuple(
                    SubtitleReading(time_ms=t, text="人分三六九等" if i < 3 else "肉分五花三层")
                    for i, (t, _) in enumerate(samples)
                )
            )

    deps = LocalizerDeps(
        aweme_id="7001",
        workflow_id="video-7001-g2",
        channel_id="chan_1",
        transcript_key="work/7001/g2/r0/transcript.json",
        subtitle_key="work/7001/g2/r0/subtitles.json",
        source_video_key="work/7001/g2/r0/source.mp4",
        syllables_per_sec=4,
        segment_count=1,
        contextual=True,
    )
    review_store.put_bytes(deps.source_video_key, b"captured source")
    monkeypatch.setattr(
        module,
        "read_transcript_document",
        lambda *_: SimpleNamespace(segments=[SimpleNamespace(id=0, start_ms=24000, end_ms=30000)]),
    )
    monkeypatch.setattr(module, "source_frame", lambda *_: b"frame pixels")
    monkeypatch.setattr(module, "read_subtitle_document", lambda *_: SimpleNamespace(region=None))
    reader = Reader()
    activity = SourceEvidenceActivity(review_store, reader)
    env = ActivityEnvironment()
    first = await env.run(activity.collect, deps)
    again = await env.run(activity.collect, deps)
    assert first == again and reader.calls == 1
    assert [r.text for r in first.evidence[0].readings] == ["人分三六九等", "肉分五花三层"]
    with pytest.raises(ApplicationError, match="captured generation"):
        await env.run(
            activity.collect,
            deps.model_copy(update={"source_video_key": "work/7001/g1/r0/source.mp4"}),
        )


async def test_retry_repairs_only_failed_reading_and_reuses_completed_segments(
    review_store, monkeypatch
):
    class Reader:
        model_id = "vision-model"
        calls = []
        failed = False

        async def read_subtitles(self, samples):
            first = samples[0][0]
            self.calls.append(first)
            if first < 2000 and not self.failed:
                self.failed = True
                raise TransientProviderError("source OCR: invalid timestamped readings")
            return SubtitleReadings(
                readings=tuple(
                    SubtitleReading(time_ms=time, text="source words") for time, _ in samples
                )
            )

    deps = LocalizerDeps(
        aweme_id="7001",
        workflow_id="source-retry",
        channel_id="chan_1",
        transcript_key="work/7001/g2/r0/transcript.json",
        subtitle_key="work/7001/g2/r0/subtitles.json",
        source_video_key="work/7001/g2/r0/source.mp4",
        syllables_per_sec=4,
        segment_count=2,
        contextual=True,
    )
    review_store.put_bytes(deps.source_video_key, b"source")
    monkeypatch.setattr(
        module,
        "read_transcript_document",
        lambda *_: SimpleNamespace(
            segments=[
                SimpleNamespace(id=0, start_ms=0, end_ms=1000),
                SimpleNamespace(id=1, start_ms=2000, end_ms=3000),
            ]
        ),
    )
    monkeypatch.setattr(module, "read_subtitle_document", lambda *_: SimpleNamespace(region=None))
    monkeypatch.setattr(module, "source_frame", lambda *_: b"frame")
    reader = Reader()
    activity = SourceEvidenceActivity(review_store, reader)
    env = ActivityEnvironment()
    with pytest.raises(ApplicationError) as error:
        await env.run(activity.collect, deps)
    assert not error.value.non_retryable
    result = await env.run(activity.collect, deps)
    assert len(result.evidence) == 2
    assert len(reader.calls) == 3


# --- reuse of the band read for the transcript -------------------------------------------

BAND_SPEC = make_input().model_copy(
    update={
        "source_snapshot": SourceSnapshot(
            source_key="source/7001.mp4",
            etag='"etag"',
            snapshot_key="work/7001/g1/r0/source.mp4",
            sha256="a" * 64,
        )
    }
)
BAND_TRANSCRIPT = "work/7001/g1/r0/transcript.json"
BAND_SUBTITLES = "work/7001/g1/r0/subtitles.json"
BAND_LINES = ((1000, 3000, "快徒儿快放手吧"), (5000, 7000, "你以为在拍电影吗"))


DETECTED_BAND = (1450, 200)  # the region below, padded by half its height


class BandReader:
    """Reads the line on screen at each frame time, unless the frame was cropped to the
    `blank` band (the dialogue is elsewhere); counts its requests."""

    model_id = "vision-model"
    frames_per_read = 8

    def __init__(self, blank=None) -> None:
        self.calls: list[list[int]] = []
        self._blank = repr(blank).encode()

    async def read_subtitles(self, samples):
        self.calls.append([t for t, _ in samples])
        return SubtitleReadings(
            readings=tuple(
                SubtitleReading(
                    time_ms=t,
                    text=""
                    if frame == self._blank
                    else next((x for a, b, x in BAND_LINES if a <= t < b), ""),
                )
                for t, frame in samples
            )
        )


class Locator:
    """The host OCR reading whole frames: each heard line is found at rows 1000-1080."""

    async def read(self, frames):
        return [
            {
                "height": 1920,
                "lines": [{"text": text, "score": 0.99, "box": [0, 1000, 1000, 1080]}],
            }
            for (_, _, text), _ in zip(BAND_LINES, frames, strict=True)
        ]


def band_deps(transcript_key: str = BAND_TRANSCRIPT) -> LocalizerDeps:
    return LocalizerDeps(
        aweme_id="7001",
        workflow_id="video-7001-g1",
        channel_id="chan_1",
        transcript_key=transcript_key,
        subtitle_key=BAND_SUBTITLES,
        source_video_key=BAND_SPEC.source_snapshot.snapshot_key,
        syllables_per_sec=4,
        segment_count=2,
        contextual=True,
    )


@pytest.fixture
def band_video(review_store, monkeypatch):
    """A 10 s source with a detected subtitle region and two heard lines; every frame taken
    is recorded with the band it was cropped to."""
    segments = (
        SttSegment(id=0, start_ms=1000, end_ms=3000, text="快徒儿快放手吧"),
        SttSegment(id=1, start_ms=5000, end_ms=7000, text="你以为在拍电影吗"),
    )
    doc = TranscriptDocument(language="zh", duration_ms=10_000, segments=segments, words=())
    review_store.put_bytes(BAND_TRANSCRIPT, doc.model_dump_json().encode())
    subs = SubtitleDocument(
        width=1080,
        height=1920,
        region=BBox(x=40, y=1500, w=1000, h=100),
        cues=(),
        duration_ms=10_000,
    )
    review_store.put_bytes(BAND_SUBTITLES, subs.model_dump_json().encode())
    review_store.put_bytes(BAND_SPEC.source_snapshot.snapshot_key, b"source video")
    taken: list[tuple[int, tuple[int, int] | None]] = []

    def frame(_video, time_ms, _output, band=None):
        taken.append((time_ms, band))
        return repr(band).encode()

    monkeypatch.setattr(module, "source_frame", frame)
    monkeypatch.setattr(complete_module, "source_frame", frame)
    return taken


async def read_band(store, reader, locator=None) -> Transcript:
    return await ActivityEnvironment().run(
        CompleteTranscriptActivity(store, reader, locator).complete_transcript,
        BAND_SPEC,
        Transcript(transcript_key=BAND_TRANSCRIPT, segment_count=2),
        SubtitleTrack(subtitle_key=BAND_SUBTITLES, region=None),
    )


async def test_evidence_takes_the_band_read_for_the_transcript_without_reading_again(
    review_store, band_video
):
    reader = BandReader()
    completed = await read_band(review_store, reader)
    band_calls = len(reader.calls)
    assert band_calls == 3  # 20 frames, 8 to a request
    taken = len(band_video)
    result = await ActivityEnvironment().run(
        SourceEvidenceActivity(review_store, reader).collect,
        band_deps(completed.transcript_key),
    )
    assert len(reader.calls) == band_calls and len(band_video) == taken
    assert [[r.text for r in e.readings] for e in result.evidence] == [
        ["快徒儿快放手吧"],
        ["你以为在拍电影吗"],
    ]
    # Each reading is dated at the band frame it was read on, within a quarter second of
    # the moment the evidence step samples.
    first = result.evidence[0].readings[0].time_ms
    assert first % 500 == 250 and 1000 <= first < 3000


async def test_evidence_reads_afresh_when_the_transcript_read_another_band(
    review_store, band_video
):
    # The detected band shows no dialogue; the transcript read the rows it was found on.
    reader = BandReader(blank=DETECTED_BAND)
    completed = await read_band(review_store, reader, Locator())
    assert len([t for t, band in band_video if band == (960, 160)]) == 20
    before, taken = len(reader.calls), len(band_video)
    result = await ActivityEnvironment().run(
        SourceEvidenceActivity(review_store, reader).collect,
        band_deps(completed.transcript_key),
    )
    # The evidence step reads its own band, as before: those frames were never kept.
    assert len(reader.calls) == before + 2  # eight frames a segment, eight to a request
    assert {band for _, band in band_video[taken:]} == {DETECTED_BAND}
    assert [e.readings for e in result.evidence] == [(), ()]


async def test_evidence_reads_afresh_when_no_band_was_kept(review_store, band_video):
    reader = BandReader()
    result = await ActivityEnvironment().run(
        SourceEvidenceActivity(review_store, reader).collect, band_deps()
    )
    assert len(reader.calls) == 2  # eight frames a segment, eight to a request
    assert {band for _, band in band_video} == {DETECTED_BAND}
    assert [[r.text for r in e.readings] for e in result.evidence] == [
        ["快徒儿快放手吧"],
        ["你以为在拍电影吗"],
    ]
