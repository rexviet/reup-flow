"""The burned-in subtitle band is read across the whole video, once, and its lines are the
words of the segments they are spoken in; a line nobody is heard saying becomes a segment."""

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities import complete_transcript as module
from localization.activities.complete_transcript import (
    CompleteTranscriptActivity,
    uncovered_spans,
    with_screen_text,
)
from localization.activities.localizer_ports import read_transcript_document
from localization.contracts import (
    BBox,
    SttSegment,
    SubtitleCue,
    SubtitleDocument,
    SubtitleTrack,
    Transcript,
    TranscriptDocument,
)
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.providers.errors import TransientProviderError
from localization.storage.object_store import work_key
from tests.support.inputs import make_input

SPEC = make_input()
TRANSCRIPT_KEY = work_key(SPEC.aweme_id, 0, "transcript.json")
SUBTITLE_KEY = work_key(SPEC.aweme_id, 0, "subtitles.json")


def seg(i: int, start: int, end: int, text: str = "说话") -> SttSegment:
    return SttSegment(id=i, start_ms=start, end_ms=end, text=text)


def cue(start: int, end: int) -> SubtitleCue:
    return SubtitleCue(start_ms=start, end_ms=end)


# --- the spans ---------------------------------------------------------------------------


def test_the_spans_are_where_a_subtitle_is_shown_and_nobody_speaks() -> None:
    # g1 of 7691886043717039013: one cue over the whole clip, speech missing twice.
    segments = [seg(0, 500, 17_900), seg(1, 21_900, 27_400), seg(2, 31_700, 35_500)]
    assert uncovered_spans([cue(500, 35_500)], segments) == [(17_900, 21_900), (27_400, 31_700)]


def test_a_pause_between_two_spoken_lines_is_not_a_span() -> None:
    segments = [seg(0, 0, 2000), seg(1, 2900, 5000)]
    assert uncovered_spans([cue(0, 5000)], segments) == []


def test_a_span_runs_to_the_edges_of_its_cue_and_never_past_them() -> None:
    segments = [seg(0, 3000, 4000)]
    assert uncovered_spans([cue(0, 6000), cue(9000, 12_000)], segments) == [
        (0, 3000),
        (4000, 6000),
        (9000, 12_000),
    ]


def test_overlapping_segments_are_one_covered_stretch() -> None:
    segments = [seg(0, 1000, 5000), seg(1, 2000, 3000), seg(2, 4500, 9000)]
    assert uncovered_spans([cue(0, 10_000)], segments) == []


def test_no_cue_means_no_span() -> None:
    assert uncovered_spans([], [seg(0, 0, 1000)]) == []


# --- the lines in place of what was heard ------------------------------------------------


def reading(time_ms: int, text: str) -> SubtitleReading:
    return SubtitleReading(time_ms=time_ms, text=text)


def doc_of(*segments: SttSegment) -> TranscriptDocument:
    return TranscriptDocument(language="zh", duration_ms=40_000, segments=segments, words=())


def texts(doc: TranscriptDocument):
    return [(s.id, s.start_ms, s.end_ms, s.text, s.source) for s in doc.segments]


def test_a_misheard_segment_says_the_line_shown_while_it_is_spoken() -> None:
    # 7713484016625079227: "有鸡" was shown for under a second, between two frames of the
    # 4 s cue grid, and the speech-to-text heard Korean "휴지?" (tissue) under the music.
    doc = doc_of(seg(0, 7002, 7402, "휴지?"), seg(1, 9882, 10_682, "강월래"))
    lines = [(7250, 8250, "有鸡"), (9750, 11_250, "看我嘞")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 7002, 7402, "有鸡", "speech"),
        (1, 9882, 10_682, "看我嘞", "speech"),
    ]


def test_a_line_belongs_to_the_segment_it_shares_the_most_time_with() -> None:
    # The first line lingers 250 ms into the second segment: it is still the first's.
    doc = doc_of(seg(0, 0, 2000, "一"), seg(1, 1750, 4000, "二"))
    lines = [(0, 2000, "第一句"), (2000, 4000, "第二句")]
    assert [s.text for s in with_screen_text(doc, lines).segments] == ["第一句", "第二句"]


def test_two_lines_shown_in_one_segment_are_two_segments_in_order() -> None:
    doc = doc_of(seg(0, 0, 4000, "听错了"))
    lines = [(0, 2000, "第一句"), (2250, 4000, "第二句")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 0, 2000, "第一句", "speech"),
        (1, 2000, 4000, "第二句", "speech"),
    ]


def test_a_reply_cutting_into_a_heard_line_is_its_own_line() -> None:
    # 7675503145312685331: heard as one line from 370.97 s to 373.61 s; the screen showed
    # another speaker's "嗯嗯" first, then the line that was heard.
    doc = doc_of(seg(0, 370_966, 373_606, "你们要不要来演唱会给爱丽的歌捧场"))
    lines = [(370_750, 371_750, "嗯嗯"), (371_750, 374_250, "你们要不要来演唱会给爱丽的歌捧场")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 370_966, 371_500, "嗯嗯", "speech"),
        (1, 371_500, 373_606, "你们要不要来演唱会给爱丽的歌捧场", "speech"),
    ]


def test_a_line_with_no_time_of_its_own_is_said_with_the_line_before() -> None:
    doc = doc_of(seg(0, 0, 3000, "听错了"))
    lines = [(0, 1000, "第一句"), (1000, 1250, "嗯"), (1250, 3000, "第二句")]
    assert [s.text for s in with_screen_text(doc, lines).segments] == ["第一句", "嗯 第二句"]


def test_a_line_the_speech_to_text_cut_in_two_is_one_segment() -> None:
    doc = doc_of(seg(0, 0, 1500, "前半"), seg(1, 1600, 3000, "后半"), seg(2, 5000, 6000, "三"))
    lines = [(0, 3000, "一整句话"), (5000, 6000, "第三句")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 0, 3000, "一整句话", "speech"),
        (1, 5000, 6000, "第三句", "speech"),
    ]


def test_a_segment_no_line_is_shown_in_keeps_what_was_heard() -> None:
    doc = doc_of(seg(0, 0, 1000, "画外音"), seg(1, 3000, 4000, "听错了"))
    assert [s.text for s in with_screen_text(doc, [(3000, 4000, "对的")]).segments] == [
        "画外音",
        "对的",
    ]


def test_speech_the_screen_shows_no_line_for_is_marked_heard() -> None:
    # 7710124092921318707: the engine noise came back as "7" at 2.9 s, where the screen
    # shows only name cards, and it was dubbed "Bảy.".
    doc = doc_of(seg(0, 2908, 3248, "7"), seg(1, 5000, 6000, "听错了"))
    assert [s.source for s in with_screen_text(doc, [(5000, 6000, "对的")]).segments] == [
        "heard",
        "speech",
    ]


def test_with_no_line_read_at_all_the_speech_is_not_marked() -> None:
    doc = doc_of(seg(0, 0, 1000, "你好"))
    assert [s.source for s in with_screen_text(doc, []).segments] == ["speech"]


def test_a_line_nobody_is_heard_saying_becomes_a_subtitle_segment() -> None:
    doc = doc_of(seg(0, 0, 1000, "一"))
    assert texts(with_screen_text(doc, [(0, 1000, "第一句"), (2000, 3000, "没人说")])) == [
        (0, 0, 1000, "第一句", "speech"),
        (1, 2000, 3000, "没人说", "subtitle"),
    ]


def test_a_line_read_again_after_a_flicker_is_not_dubbed_twice() -> None:
    # 7713484016625079227: "真的假的" was read, then a blank frame, then read again past
    # the end of its spoken segment.
    doc = doc_of(seg(0, 52_400, 53_100, "真的假的"))
    lines = [(52_250, 52_750, "真的假的"), (53_250, 54_250, "真的假的？")]
    assert texts(with_screen_text(doc, lines)) == [(0, 52_400, 53_100, "真的假的", "speech")]


def test_a_new_line_sharing_a_name_is_not_discarded_as_a_repeat() -> None:
    doc = doc_of(seg(0, 120_538, 121_158, "ロロ"))
    lines = [(121_250, 121_750, "柔柔"), (122_750, 123_750, "我的柔柔")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 120_538, 121_158, "柔柔", "speech"),
        (1, 122_750, 123_750, "我的柔柔", "subtitle"),
    ]


def test_a_line_shown_just_after_its_segment_is_that_segments_line() -> None:
    # 7713484016625079227: heard as "怎麼講呢" from 52.47 s to 53.11 s; "真的假的" showed
    # from 53.25 s, after the segment ended.
    doc = doc_of(seg(0, 52_474, 53_114, "怎麼講呢"), seg(1, 54_674, 55_554, "賣鑽石"))
    lines = [(53_250, 53_750, "真的假的"), (54_750, 55_750, "卖钻石")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 52_474, 53_114, "真的假的", "speech"),
        (1, 54_674, 55_554, "卖钻石", "speech"),
    ]


def test_a_line_far_from_any_lineless_segment_is_unspoken() -> None:
    doc = doc_of(seg(0, 0, 1000, "一"), seg(1, 5000, 6000, "听错了"))
    lines = [(0, 1000, "第一句"), (1250, 1750, "没人说")]
    assert [(s.text, s.source) for s in with_screen_text(doc, lines).segments] == [
        ("第一句", "speech"),
        ("没人说", "subtitle"),
        ("听错了", "heard"),
    ]


def test_a_line_read_again_inside_one_segment_is_said_once() -> None:
    doc = doc_of(seg(0, 40_000, 46_000, "听错了"))
    lines = [(40_000, 41_000, "鱼饵"), (41_000, 43_000, "张太公钓鱼"), (43_000, 44_000, "鱼饵")]
    assert [s.text for s in with_screen_text(doc, lines).segments] == ["鱼饵", "张太公钓鱼"]


def test_an_unspoken_line_shown_twice_is_kept_once() -> None:
    doc = doc_of(seg(0, 0, 1000, "一"))
    lines = [(0, 1000, "一"), (2000, 2500, "没人说"), (3000, 3500, "没人说")]
    assert texts(with_screen_text(doc, lines)) == [
        (0, 0, 1000, "一", "speech"),
        (1, 2000, 2500, "没人说", "subtitle"),
    ]


def test_a_sung_segment_is_left_to_its_lyrics() -> None:
    sung = SttSegment(id=0, start_ms=0, end_ms=3000, text="唱的", kind="singing")
    doc = doc_of(sung)
    assert texts(with_screen_text(doc, [(0, 3000, "歌词")])) == [
        (0, 0, 3000, "唱的", "speech"),
        (1, 0, 3000, "歌词", "subtitle"),
    ]


# --- the activity ------------------------------------------------------------------------


def timeline(*lines: tuple[int, int, str]):
    """The text on screen at `t`, from (start, end, text) lines; blank elsewhere."""
    return lambda t: next((text for a, b, text in lines if a <= t < b), "")


class Reader:
    model_id = "vision-model"

    def __init__(self, text_at=lambda t: "屏幕上的字", fail_first: bool = False) -> None:
        self.calls: list[list[int]] = []
        self._text_at = text_at
        self._fail = fail_first

    async def read_subtitles(self, samples):
        self.calls.append([t for t, _ in samples])
        if self._fail:
            self._fail = False
            raise TransientProviderError("source OCR: invalid timestamped readings")
        return SubtitleReadings(readings=tuple(reading(t, self._text_at(t)) for t, _ in samples))


REGION = BBox(x=40, y=1500, w=1000, h=100)


def put_inputs(store, segments, cues, region=REGION) -> None:
    doc = TranscriptDocument(language="zh", duration_ms=40_000, segments=segments, words=())
    store.put_bytes(TRANSCRIPT_KEY, doc.model_dump_json().encode())
    subs = SubtitleDocument(width=1080, height=1920, region=region, cues=cues)
    store.put_bytes(SUBTITLE_KEY, subs.model_dump_json().encode())
    store.put_bytes(SPEC.video_key, b"source video")


@pytest.fixture
def frames(monkeypatch):
    taken: list[int] = []

    def frame(video, time_ms, output, band=None):
        assert video.read_bytes() == b"source video"
        assert band is not None
        taken.append(time_ms)
        return b"frame"

    monkeypatch.setattr(module, "source_frame", frame)
    return taken


def run(store, reader):
    activity = CompleteTranscriptActivity(store, reader)
    return ActivityEnvironment().run(
        activity.complete_transcript,
        SPEC,
        Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=3),
        SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=None),
    )


async def test_a_dubbed_run_reads_the_whole_band_and_speaks_the_lines_shown(
    review_store, frames
) -> None:
    put_inputs(
        review_store,
        (seg(0, 7002, 7402, "휴지?"), seg(1, 21_900, 27_400, "二")),
        (cue(8000, 12_000),),
    )
    reader = Reader(text_at=timeline((7000, 8000, "有鸡"), (18_000, 21_000, "没人说")))
    result = await run(review_store, reader)
    assert result.transcript_key == work_key(SPEC.aweme_id, 0, "transcript.subtitles.json")
    doc = read_transcript_document(review_store, result.transcript_key)
    assert [(s.start_ms, s.end_ms, s.text, s.source) for s in doc.segments] == [
        (7002, 7402, "有鸡", "speech"),
        (18_250, 21_250, "没人说", "subtitle"),
        (21_900, 27_400, "二", "heard"),
    ]
    assert result.segment_count == 3
    # Every half second of the video, not only where the sparse cues are.
    assert sorted(frames) == list(range(250, 40_000, 500))
    # The transcript as heard is kept.
    assert read_transcript_document(review_store, TRANSCRIPT_KEY).segments[0].text == "휴지?"


async def test_each_batch_is_read_once_and_a_failed_read_is_retried_alone(
    review_store, frames
) -> None:
    put_inputs(review_store, (seg(0, 0, 2000),), (cue(0, 2000),))
    reader = Reader(fail_first=True)
    with pytest.raises(ApplicationError) as error:
        await run(review_store, reader)
    assert not error.value.non_retryable
    first = await run(review_store, reader)
    calls = len(reader.calls)
    again = await run(review_store, reader)
    assert first == again
    assert len(reader.calls) == calls == 1 + 10  # one failure, then each of 10 batches once


async def test_a_transcript_the_screen_agrees_with_is_returned_as_it_is(
    review_store, frames
) -> None:
    segments = (seg(0, 0, 5000, "屏幕上的字"),)
    put_inputs(review_store, segments, (cue(0, 5000),))
    reader = Reader(text_at=timeline((0, 5000, "屏幕上的字")))
    result = await run(review_store, reader)
    assert result == Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=3)


async def test_a_video_without_burned_in_subtitles_is_not_read(review_store, frames) -> None:
    put_inputs(review_store, (seg(0, 0, 1000),), (), region=None)
    reader = Reader()
    result = await run(review_store, reader)
    assert result.transcript_key == TRANSCRIPT_KEY and reader.calls == []


async def test_a_band_with_nothing_readable_leaves_the_transcript_as_it_is(
    review_store, frames
) -> None:
    put_inputs(review_store, (seg(0, 0, 1000),), (cue(0, 5000),))
    result = await run(review_store, Reader(text_at=lambda t: ""))
    assert result.transcript_key == TRANSCRIPT_KEY


async def test_completing_a_completed_transcript_changes_nothing(review_store, frames) -> None:
    put_inputs(review_store, (seg(0, 0, 1000), seg(1, 5000, 6000)), (cue(0, 6000),))
    reader = Reader(text_at=timeline((0, 1000, "一"), (2000, 3000, "没人说"), (5000, 6000, "二")))
    first = await run(review_store, reader)
    activity = CompleteTranscriptActivity(review_store, reader)
    again = await ActivityEnvironment().run(
        activity.complete_transcript,
        SPEC,
        first,
        SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=None),
    )
    assert again == first


# --- subtitles only: the whole subtitle band is read ----------------------------------------

SUBTITLES_ONLY = SPEC.model_copy(
    update={"delivery_mode": "review_project", "localize_mode": "subtitles_only"}
)


def test_a_line_runs_from_the_frame_it_is_first_read_on_to_the_last() -> None:
    """A line holds only time it is known to be on screen: from its first frame to the frame
    after its last. Starting it earlier reaches back into the line before, and a frame
    taken there (the Localizer's evidence) reads that line instead."""
    from localization.activities.complete_transcript import FULL_STEP_MS, lines_from_readings

    text_at = timeline((8000, 10_000, "权时宪…"), (10_000, 12_000, "啊…你干嘛？"))
    readings = [reading(t, text_at(t)) for t in range(250, 14_000, FULL_STEP_MS)]
    assert lines_from_readings(readings, 14_000) == [
        (8250, 10_250, "权时宪…"),
        (10_250, 12_250, "啊…你干嘛？"),
    ]


def test_a_misread_character_does_not_split_a_line() -> None:
    from localization.activities.complete_transcript import lines_from_readings

    texts = ["你刚才那样很不礼貌", "你刚才那样很不礼貌", "你刚才那样很不礼猊", "你刚才那样很不礼貌"]
    readings = [reading(250 + 500 * i, text) for i, text in enumerate(texts)]
    assert [text for *_, text in lines_from_readings(readings, 5000)] == ["你刚才那样很不礼貌"]


def test_two_lines_that_share_words_are_two_lines() -> None:
    """7701648680104758554 at 18.75 s and 20.25 s: two lines, 0.6 alike, one after the
    other with no blank between them."""
    from localization.activities.complete_transcript import lines_from_readings

    texts = ["你和他一起看的电影？"] * 3 + ["和同学不能一起看电影吗"] * 3
    readings = [reading(250 + 500 * i, text) for i, text in enumerate(texts)]
    assert [text for *_, text in lines_from_readings(readings, 5000)] == [
        "你和他一起看的电影？",
        "和同学不能一起看电影吗",
    ]


def test_the_same_line_after_a_blank_is_shown_again() -> None:
    from localization.activities.complete_transcript import lines_from_readings

    texts = ["张知安", "", "张知安"]
    readings = [reading(250 + 500 * i, text) for i, text in enumerate(texts)]
    assert len(lines_from_readings(readings, 2000)) == 2


def test_a_line_never_runs_past_the_video() -> None:
    from localization.activities.complete_transcript import lines_from_readings

    assert lines_from_readings([reading(250, "开头"), reading(1750, "结尾")], 1900) == [
        (250, 750, "开头"),
        (1750, 1900, "结尾"),
    ]


def put_subtitles_only(store, cues, duration_ms=20_000, region=REGION) -> None:
    doc = TranscriptDocument(language=None, duration_ms=None, segments=(), words=())
    store.put_bytes(TRANSCRIPT_KEY, doc.model_dump_json().encode())
    subs = SubtitleDocument(
        width=1080, height=1920, region=region, cues=cues, duration_ms=duration_ms
    )
    store.put_bytes(SUBTITLE_KEY, subs.model_dump_json().encode())
    store.put_bytes(SPEC.video_key, b"source video")


def run_subtitles_only(store, reader):
    activity = CompleteTranscriptActivity(store, reader)
    return ActivityEnvironment().run(
        activity.complete_transcript,
        SUBTITLES_ONLY,
        Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=0),
        SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=REGION),
    )


async def test_a_subtitles_only_run_reads_lines_the_sparse_cues_missed(review_store, frames):
    # 7701648680104758554: the cues, from a frame every 4 s, start at 9 s and 15 s; the
    # lines shown from 8 s to 9 s and from 13.5 s to 15 s lie wholly outside them.
    put_subtitles_only(review_store, (cue(9000, 12_000), cue(15_000, 18_000)))
    reader = Reader(
        text_at=timeline(
            (8000, 9000, "权时宪…"),
            (9000, 12_000, "啊…你干嘛？"),
            (13_500, 15_000, "你刚才那样很不礼貌"),
            (15_000, 18_000, "我同学"),
        )
    )
    result = await run_subtitles_only(review_store, reader)
    doc = read_transcript_document(review_store, result.transcript_key)
    assert [s.text for s in doc.segments] == [
        "权时宪…",
        "啊…你干嘛？",
        "你刚才那样很不礼貌",
        "我同学",
    ]
    assert {s.source for s in doc.segments} == {"subtitle"}
    assert result.segment_count == 4


async def test_the_whole_band_is_read_two_frames_a_second_eight_to_a_request(review_store, frames):
    put_subtitles_only(review_store, (cue(9000, 12_000),), duration_ms=20_000)
    reader = Reader(text_at=lambda t: "")
    await run_subtitles_only(review_store, reader)
    assert sorted(frames) == list(range(250, 20_000, 500))
    assert all(1 <= len(call) <= 8 for call in reader.calls)
    assert len(reader.calls) == 5


def test_a_reading_of_dashes_only_is_no_line() -> None:
    # 7710124092921318707 at 2:08: the band showed a dash, read as "一", and the shout
    # under it ("Yes!") was dubbed as if a subtitle showed it.
    from localization.activities.complete_transcript import lines_from_readings

    readings = [
        reading(1000, "一一"),
        reading(1500, "——"),
        reading(2000, "一"),
        reading(3000, "一一我来了"),
    ]
    assert [text for *_, text in lines_from_readings(readings, 5000)] == ["一一我来了"]


# --- the band, checked against what is heard ---------------------------------------------


class Locator:
    """The host OCR reading whole frames: `found` maps a time to (text, top, bottom)."""

    def __init__(self, found=None) -> None:
        self.found = found or {}
        self.calls = 0

    async def read(self, frames):
        self.calls += 1
        return [
            {
                "height": 1920,
                "width": 1080,
                "lines": [
                    {"text": text, "score": 0.99, "box": [0, top, 1000, bottom]}
                    for text, top, bottom in [self.found.get(i, ("", 0, 0))]
                    if text
                ],
            }
            for i, _ in enumerate(frames)
        ]


@pytest.fixture
def any_frames(monkeypatch):
    bands: list = []

    def frame(video, time_ms, output, band=None):
        bands.append(band)
        return b"frame"

    monkeypatch.setattr(module, "source_frame", frame)
    return bands


HEARD = (seg(0, 1000, 3000, "快徒儿快放手吧"), seg(1, 5000, 7000, "你以为在拍电影吗"))


def run_checked(store, reader, locator):
    activity = CompleteTranscriptActivity(store, reader, locator)
    return ActivityEnvironment().run(
        activity.complete_transcript,
        SPEC,
        Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=2),
        SubtitleTrack(subtitle_key=SUBTITLE_KEY, region=None),
    )


async def test_a_band_that_shows_what_is_heard_is_read_as_detected(review_store, any_frames):
    put_inputs(review_store, HEARD, ())
    reader = Reader(
        text_at=timeline((1000, 3000, "快徒儿 快放手吧"), (5000, 7000, "你以为在拍电影吗"))
    )
    locator = Locator()
    await run_checked(review_store, reader, locator)
    assert locator.calls == 0
    assert set(any_frames) == {(1450, 200)}


async def test_a_band_that_does_not_show_what_is_heard_moves_to_where_it_is(
    review_store, any_frames
):
    # The detected band holds a disclaimer that stays all video; the dialogue is higher up.
    put_inputs(review_store, HEARD, ())
    reader = Reader(text_at=lambda t: "剧情演绎 无不良引导")
    locator = Locator({0: ("快徒儿快放手吧", 850, 918), 1: ("你以为在拍电影吗", 852, 920)})
    await run_checked(review_store, reader, locator)
    assert locator.calls == 1
    probes, scans, whole = any_frames[:2], any_frames[2:4], any_frames[4:]
    assert probes == [(1450, 200)] * 2 and scans == [None, None]
    assert set(whole) == {(817, 136)}


async def test_heard_words_found_nowhere_on_screen_leave_the_transcript_as_heard(
    review_store, any_frames
):
    put_inputs(review_store, HEARD, ())
    transcript = Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=2)
    result = await run_checked(review_store, Reader(text_at=lambda t: "剧情演绎"), Locator())
    assert result == transcript
    assert len(any_frames) == 4  # two probes in the band, two whole frames; nothing more


async def test_speech_with_too_few_chinese_words_to_check_reads_the_band_as_detected(
    review_store, any_frames
):
    put_inputs(review_store, (seg(0, 1000, 3000, "Hello there"), seg(1, 5000, 7000, "好")), ())
    locator = Locator()
    await run_checked(review_store, Reader(), locator)
    assert locator.calls == 0
