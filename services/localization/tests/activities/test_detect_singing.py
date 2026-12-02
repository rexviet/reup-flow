"""Which segments are sung: long enough segments are asked about once each, the answer
marks them in a new transcript document, and with no model nothing is asked at all."""

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities import detect_singing as module
from localization.activities.detect_singing import DetectSingingActivity
from localization.activities.localizer_ports import read_transcript_document
from localization.contracts import (
    CollectionSnapshot,
    SingingCheck,
    SttSegment,
    Transcript,
    TranscriptDocument,
)
from localization.providers.errors import TransientProviderError
from localization.storage.object_store import work_key
from tests.support.inputs import make_input

SPEC = make_input()
TRANSCRIPT_KEY = work_key(SPEC.aweme_id, 0, "transcript.json")
VOCALS_KEY = work_key(SPEC.aweme_id, 0, "vocals.wav")
TRANSCRIPT = Transcript(transcript_key=TRANSCRIPT_KEY, segment_count=5)
SOURCE_KEY = TRANSCRIPT_KEY.rsplit("/", 1)[0] + "/source.mp4"
CLIPPED: list[bytes] = []
SONG = {0, 3000, 6000}  # the starts of three sung segments in a row


class Detector:
    model_id = "audio/model"
    lyrics_model_id = "text/model"

    def __init__(
        self, sung: set[int], fail_first: bool = False, spoken: frozenset[int] = frozenset()
    ) -> None:
        self.asked: list[int] = []
        self.read: list[list[tuple[int, str, bool]]] = []
        self._sung = sung
        self._fail = fail_first
        self._spoken = spoken

    async def spoken_lines(self, lines: list[tuple[int, str, bool]]) -> set[int]:
        self.read.append(lines)
        return {i for i, _, sung in lines if sung} & self._spoken

    async def is_singing(self, wav: bytes) -> bool:
        start = int(wav.decode())
        self.asked.append(start)
        if self._fail:
            self._fail = False
            raise TransientProviderError("singing: the reply is not the requested JSON")
        return start in self._sung


@pytest.fixture
def inputs(review_store, monkeypatch):
    segments = (
        SttSegment(id=0, start_ms=0, end_ms=3000, text="唱"),
        SttSegment(id=1, start_ms=3000, end_ms=6000, text="唱"),
        SttSegment(id=2, start_ms=6000, end_ms=9000, text="唱"),
        SttSegment(id=3, start_ms=9200, end_ms=10_500, text="短"),
        SttSegment(id=4, start_ms=12_000, end_ms=15_000, text="说"),
    )
    doc = TranscriptDocument(language="zh", duration_ms=15_000, segments=segments, words=())
    review_store.put_bytes(TRANSCRIPT_KEY, doc.model_dump_json().encode())
    review_store.put_bytes(VOCALS_KEY, b"vocals")

    def clip(audio, start_ms, end_ms, out):
        assert audio.read_bytes() in (b"vocals", b"source")
        CLIPPED.append(audio.read_bytes())
        return str(start_ms).encode()

    CLIPPED.clear()
    monkeypatch.setattr(module, "audio_clip", clip)
    return review_store


def run(store, detector, spec=SPEC, whole_songs=frozenset()) -> SingingCheck:
    activity = DetectSingingActivity(store, detector, whole_songs)
    return ActivityEnvironment().run(activity.detect_singing, spec, TRANSCRIPT, VOCALS_KEY)


NOVA = CollectionSnapshot(id="00000000-0000-4000-8000-000000000001", name="Nova")
WHOLE = SPEC.model_copy(update={"collection": NOVA})


async def test_sung_segments_are_marked_in_a_new_document(inputs) -> None:
    detector = Detector(sung=SONG)
    check = await run(inputs, detector)
    # The segment under two seconds is never asked; it sits right after the song, so it is
    # sung with it.
    assert check.checked and check.singing_ids == (0, 1, 2, 3)
    assert check.transcript.transcript_key == work_key(SPEC.aweme_id, 0, "transcript.singing.json")
    doc = read_transcript_document(inputs, check.transcript.transcript_key)
    assert [s.kind for s in doc.segments] == ["singing"] * 4 + ["speech"]
    assert sorted(detector.asked) == [0, 3000, 6000, 12_000]


async def test_a_line_talked_over_the_song_is_dubbed(inputs) -> None:
    # The middle line's words are a character talking; without it no three sung lines are
    # left in a row, so nothing keeps its original sound.
    detector = Detector(sung=SONG, spoken=frozenset({1}))
    check = await run(inputs, detector)
    assert check == SingingCheck(transcript=TRANSCRIPT, checked=True)
    assert [sung for _, _, sung in detector.read[0]] == [True] * 4 + [False]


async def test_a_short_line_whose_words_are_talk_is_dubbed(inputs) -> None:
    # The short line after the song is too short to be asked and joins the song, but its
    # words are a character talking: it keeps its dub.
    detector = Detector(sung=SONG, spoken=frozenset({3}))
    check = await run(inputs, detector)
    assert check.singing_ids == (0, 1, 2)


async def test_a_line_between_sung_lines_is_sung_where_songs_are_sung_whole(inputs) -> None:
    detector = Detector(sung={0, 6000})
    check = await run(inputs, detector, WHOLE, frozenset({"Nova"}))
    assert check.singing_ids == (0, 1, 2, 3)
    # Elsewhere the two sung lines are no song: everything is dubbed.
    elsewhere = await run(inputs, detector, WHOLE, frozenset({"Other"}))
    assert elsewhere == SingingCheck(transcript=TRANSCRIPT, checked=True)


async def test_a_few_lines_between_sung_lines_are_sung_where_songs_are_sung_whole(inputs) -> None:
    # Three lines between two sung ones, each pause at most a second and a half: one song.
    check = await run(inputs, Detector(sung={0, 12_000}), WHOLE, frozenset({"Nova"}))
    assert check.singing_ids == (0, 1, 2, 3, 4)


def test_more_lines_between_sung_lines_than_a_song_holds_are_left_alone() -> None:
    lines = [SttSegment(id=i, start_ms=i * 1000, end_ms=i * 1000 + 900, text="x") for i in range(6)]
    assert module.between_sung_lines(lines, {0, 5}) == set()
    assert module.between_sung_lines(lines, {0, 4}) == {1, 2, 3}


async def test_a_line_between_sung_lines_whose_words_are_talk_is_dubbed(inputs) -> None:
    detector = Detector(sung={0, 6000}, spoken=frozenset({1}))
    check = await run(inputs, detector, WHOLE, frozenset({"Nova"}))
    assert check.singing_ids == (0, 2, 3)


async def test_the_words_are_read_once(inputs) -> None:
    detector = Detector(sung=SONG)
    await run(inputs, detector)
    await run(inputs, detector)
    assert len(detector.read) == 1


async def test_a_lone_sung_segment_stays_speech(inputs) -> None:
    # One line the model calls sung is most often spoken over music: it keeps its dub.
    check = await run(inputs, Detector(sung={12_000}))
    assert check == SingingCheck(transcript=TRANSCRIPT, checked=True)


async def test_every_answer_is_asked_once(inputs) -> None:
    detector = Detector(sung=SONG, fail_first=True)
    with pytest.raises(ApplicationError) as error:
        await run(inputs, detector)
    assert not error.value.non_retryable
    first = await run(inputs, detector)
    again = await run(inputs, detector)
    assert first == again
    assert len(detector.asked) == 5  # one failure, then each long segment once


async def test_nothing_sung_leaves_the_transcript_as_it_is(inputs) -> None:
    check = await run(inputs, Detector(sung=set()))
    assert check == SingingCheck(transcript=TRANSCRIPT, checked=True)


async def test_without_a_model_nothing_is_asked_and_the_check_says_so(inputs) -> None:
    check = await run(inputs, None)
    assert check == SingingCheck(transcript=TRANSCRIPT, checked=False)


def test_the_clip_asked_about_is_the_segments_own_stretch_of_the_audio(tmp_path) -> None:
    from localization.activities.synthesize import wav_duration_ms
    from tests.support.tts_fakes import make_wav

    vocals = tmp_path / "vocals.wav"
    vocals.write_bytes(make_wav(5.0))
    wav = module.audio_clip(vocals, 1000, 3500, tmp_path / "clip.wav")
    assert wav[:4] == b"RIFF" and wav_duration_ms(wav) == 2500
    assert not (tmp_path / "clip.wav").exists()


async def test_the_original_audio_is_used_when_the_source_video_is_stored(inputs) -> None:
    inputs.put_bytes(SOURCE_KEY, b"source")
    check = await run(inputs, Detector(sung=SONG))
    assert check.singing_ids == (0, 1, 2, 3)
    assert set(CLIPPED) == {b"source"}


async def test_the_vocals_are_used_when_no_source_video_is_stored(inputs) -> None:
    await run(inputs, Detector(sung=set()))
    assert set(CLIPPED) == {b"vocals"}
