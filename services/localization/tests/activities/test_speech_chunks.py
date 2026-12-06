import io
import wave
from unittest.mock import AsyncMock

import pytest

from localization.activities import speech_chunks
from localization.activities import transcribe as transcribe_module
from localization.activities.speech_chunks import chunk_bounds, split_speech
from localization.activities.transcribe import TranscribeActivity
from localization.contracts import SttSegment, SttWord, TranscriptDocument
from localization.providers.errors import TransientProviderError


def wav(seconds=30):
    out = io.BytesIO()
    with wave.open(out, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(16000)
        f.writeframes(bytes(seconds * 32000))
    return out.getvalue()


def test_boundaries_merge_short_gaps_split_long_speech_and_never_duplicate_padding():
    spans = [
        {"start": 1600, "end": 16000},
        {"start": 20000, "end": 40000},
        {"start": 200000, "end": 450000},
    ]
    bounds = chunk_bounds(spans, 480000)
    assert bounds[0] == (0, 43200)
    assert len(bounds) == 3
    assert all(0 <= a < b <= 480000 and b - a <= 192000 for a, b in bounds)
    assert all(a[1] <= b[0] for a, b in zip(bounds, bounds[1:], strict=False))


def test_split_retains_pcm_and_silence_does_not_trigger_stt(monkeypatch):
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: [])
    assert split_speech(wav()) == []
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: [{"start": 16000, "end": 32000}])
    (chunk,) = split_speech(wav())
    assert (chunk.start_ms, chunk.end_ms) == (800, 2200)
    with wave.open(io.BytesIO(chunk.audio)) as f:
        assert (f.getnframes(), f.getframerate(), f.getnchannels()) == (22400, 16000, 1)


async def test_chunk_languages_offsets_and_full_duration_survive_regroup(monkeypatch):
    monkeypatch.setattr(
        speech_chunks,
        "speech_spans",
        lambda pcm: [{"start": 16000, "end": 32000}, {"start": 160000, "end": 176000}],
    )
    provider = AsyncMock()
    provider.transcribe.side_effect = [
        TranscriptDocument(
            language=lang,
            duration_ms=1400,
            segments=(SttSegment(id=0, start_ms=0, end_ms=1400, text=text),),
            words=(SttWord(text=text, start_ms=100, end_ms=700),),
        )
        for lang, text in [("ko", "안녕"), ("zh", "你好")]
    ]
    result = await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert result.duration_ms == 30000 and result.language is None
    assert [(s.id, s.language, s.start_ms, s.end_ms) for s in result.segments] == [
        (0, "ko", 900, 1500),
        (1, "zh", 9900, 10500),
    ]
    assert [w.start_ms for w in result.words] == [900, 9900]
    assert provider.transcribe.await_count == 2


async def test_a_chunk_whose_answer_cannot_be_read_is_asked_again_not_the_whole_audio(monkeypatch):
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)
    monkeypatch.setattr(
        speech_chunks,
        "speech_spans",
        lambda pcm: [{"start": 16000, "end": 32000}, {"start": 160000, "end": 176000}],
    )
    good = [
        TranscriptDocument(
            language="zh",
            duration_ms=1400,
            segments=(SttSegment(id=0, start_ms=0, end_ms=1400, text=text),),
            words=(SttWord(text=text, start_ms=100, end_ms=700),),
        )
        for text in ("你好", "再见")
    ]
    provider = AsyncMock()
    provider.transcribe.side_effect = [
        good[0],
        TransientProviderError("stt: unexpected response shape (object with keys: text)"),
        good[1],
    ]
    result = await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert [s.text for s in result.segments] == ["你好", "再见"]
    assert provider.transcribe.await_count == 3  # chunk 0 once, chunk 1 twice


async def test_a_chunk_that_keeps_failing_fails_the_activity_as_retryable(monkeypatch):
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: [{"start": 16000, "end": 32000}])
    provider = AsyncMock()
    provider.transcribe.side_effect = TransientProviderError("stt: unexpected response shape")
    with pytest.raises(TransientProviderError):
        await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert provider.transcribe.await_count == transcribe_module.CHUNK_ATTEMPTS


THREE_SPANS = [
    {"start": 16000, "end": 32000},
    {"start": 160000, "end": 176000},
    {"start": 320000, "end": 336000},
]


def heard(language, text):
    segments = (SttSegment(id=0, start_ms=0, end_ms=1400, text=text),) if text else ()
    words = (SttWord(text=text, start_ms=100, end_ms=700),) if text else ()
    return TranscriptDocument(language=language, duration_ms=1400, segments=segments, words=words)


def unreadable():
    return TransientProviderError("stt: HTTP 500")


async def test_a_chunk_that_keeps_failing_is_asked_again_in_the_language_of_the_others(
    monkeypatch,
):
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: THREE_SPANS)
    provider = AsyncMock()
    provider.transcribe.side_effect = [
        heard("ko", "안녕"),
        *[unreadable()] * transcribe_module.CHUNK_ATTEMPTS,
        heard("ko", "잘가"),
        heard("ko", ""),  # the hum, read as no speech once the language is given
    ]
    result = await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert [(s.id, s.text, s.language) for s in result.segments] == [
        (0, "안녕", "ko"),
        (1, "잘가", "ko"),
    ]
    assert result.language == "ko"
    last = provider.transcribe.await_args
    assert last.kwargs["language"] == "ko" and last.kwargs["pin_language"] is True
    assert provider.transcribe.await_count == 1 + transcribe_module.CHUNK_ATTEMPTS + 1 + 1


async def test_a_chunk_unreadable_even_in_the_shared_language_fails_the_activity(monkeypatch):
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: THREE_SPANS[:2])
    provider = AsyncMock()
    provider.transcribe.side_effect = [
        heard("ko", "안녕"),
        *[unreadable()] * transcribe_module.CHUNK_ATTEMPTS,
        unreadable(),
    ]
    with pytest.raises(TransientProviderError):
        await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert provider.transcribe.await_args.kwargs["pin_language"] is True


async def test_more_unreadable_chunks_than_the_limit_fail_without_a_pinned_retry(monkeypatch):
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)
    monkeypatch.setattr(transcribe_module, "MAX_UNREADABLE_CHUNKS", 1)
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: THREE_SPANS)
    provider = AsyncMock()
    provider.transcribe.side_effect = [
        heard("ko", "안녕"),
        *[unreadable()] * (2 * transcribe_module.CHUNK_ATTEMPTS),
    ]
    with pytest.raises(TransientProviderError):
        await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert provider.transcribe.await_count == 1 + 2 * transcribe_module.CHUNK_ATTEMPTS
    assert all("pin_language" not in call.kwargs for call in provider.transcribe.await_args_list)


async def test_no_speech_yields_empty_transcript_without_provider_calls(monkeypatch):
    monkeypatch.setattr(speech_chunks, "speech_spans", lambda pcm: [])
    provider = AsyncMock()
    result = await TranscribeActivity(object(), provider, chunked=True)._transcribe_chunks(wav())
    assert result.segments == () and result.duration_ms == 30000
    provider.transcribe.assert_not_awaited()


async def test_language_metadata_and_legacy_transcripts_reach_localizer_ports():
    import json

    from localization.activities.localizer_ports import StorePorts

    class Store:
        def get_bytes(self, key, *, produced_by):
            return json.dumps(
                {
                    "language": None,
                    "duration_ms": 4000,
                    "words": [],
                    "segments": [
                        {"id": 7, "start_ms": 0, "end_ms": 1000, "text": "안녕", "language": "ko"},
                        {"id": 8, "start_ms": 2000, "end_ms": 3000, "text": "你好"},
                    ],
                }
            ).encode()

    segments = await StorePorts(Store(), None).segments("work/7001/r0/transcript.json")
    assert [(s.id, s.language) for s in segments] == [(0, "ko"), (1, None)]


class _DictStore:
    def __init__(self):
        self.objects = {}

    def exists(self, key):
        return key in self.objects

    def get_bytes(self, key, *, produced_by):
        return self.objects[key]

    def put_bytes(self, key, body, *, content_type):
        self.objects[key] = body


async def test_a_retry_reads_only_the_chunks_the_last_attempt_did_not_finish(monkeypatch):
    monkeypatch.setattr(
        speech_chunks,
        "speech_spans",
        lambda pcm: [{"start": 16000, "end": 32000}, {"start": 160000, "end": 176000}],
    )
    monkeypatch.setattr(transcribe_module, "CHUNK_RETRY_SECONDS", 0)

    def doc(text):
        return TranscriptDocument(
            language="zh",
            duration_ms=1400,
            segments=(SttSegment(id=0, start_ms=0, end_ms=1400, text=text),),
            words=(SttWord(text=text, start_ms=100, end_ms=700),),
        )

    # Distinct samples, so the two chunks' audio (and keys) differ.
    out = io.BytesIO()
    with wave.open(out, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(16000)
        f.writeframes(bytes(i % 251 for i in range(30 * 32000)))
    audio = out.getvalue()
    store = _DictStore()
    activity = TranscribeActivity(store, AsyncMock(), chunked=True)
    cache = lambda audio: f"work/1/stt-chunk-{hash(audio)}.json"  # noqa: E731
    # The first attempt reads chunk 0, then is cut off on chunk 1.
    activity._stt.transcribe.side_effect = [doc("你好"), RuntimeError("timed out")]
    with pytest.raises(RuntimeError):
        await activity._transcribe_chunks(audio, cache)
    assert len(store.objects) == 1
    # The next asks only for chunk 1.
    activity._stt.transcribe.reset_mock(side_effect=True)
    activity._stt.transcribe.side_effect = [doc("再见")]
    result = await activity._transcribe_chunks(audio, cache)
    assert activity._stt.transcribe.await_count == 1
    assert [s.text for s in result.segments] == ["你好", "再见"]
