"""The activity that translates the stored subtitle track: it reads the track from the object
store, measures captions with the project's font and frame, asks the glossary of the run's
collection, stores the script and returns only a reference.

The track is what the vision reader really read from video 7404760082623319347; the model is a
scripted one (see tests/support/subtitle_fakes.py)."""

import pytest
from pydantic_ai.exceptions import ModelAPIError, ModelHTTPError, UnexpectedModelBehavior
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities.cover_geometry import CoverGeometry
from localization.activities.layout_captions import FontMeter
from localization.activities.persist import put_json
from localization.activities.translate_subtitles import (
    DOCUMENT_NAME,
    SCRIPT_VERSION,
    TranslateSubtitlesActivity,
    caption_box,
)
from localization.agents import subtitle_translator as tr
from localization.config import DEFAULT_CAPTION_FONT
from localization.contracts import IngestResult
from localization.contracts.source_subtitles import (
    SourceSubtitlesRef,
    SourceSubtitleTrack,
    SubtitleScript,
    SubtitleScriptRef,
)
from localization.storage.object_store import work_key
from tests.support.inputs import make_input
from tests.support.subtitle_fakes import (
    VI_FIRST_13,
    ScriptedTranslator,
    real_track,
    translated,
)

SPEC = make_input("7404760082623319347")
SUBTITLE_KEY = work_key(SPEC.aweme_id, 0, "subtitles.json")
SOURCE_KEY = work_key(SPEC.aweme_id, 0, "source-subtitles.json")
INGEST = IngestResult(
    vocals_key=work_key(SPEC.aweme_id, 0, "vocals.wav"),
    bgm_key=work_key(SPEC.aweme_id, 0, "bgm.wav"),
    duration_ms=162_447,
    width=1080,
    height=1920,
    fps=30,
)
FONT = str(DEFAULT_CAPTION_FONT)


class Row:
    def __init__(self, term_zh: str, term_vi: str, note: str | None = None) -> None:
        self.term_zh, self.term_vi, self.note = term_zh, term_vi, note


class FakeGlossary:
    def __init__(self, *rows: Row) -> None:
        self.rows = rows
        self.asked: list[tuple[str | None, str]] = []

    async def lookup(self, *, collection_id, channel_id, terms):
        self.asked.append((collection_id, channel_id))
        return list(self.rows)


async def put_track(store, count: int | None = 13) -> SourceSubtitlesRef:
    lines = (await real_track())[:count]
    put_json(store, SOURCE_KEY, SourceSubtitleTrack(subtitle_key=SUBTITLE_KEY, lines=tuple(lines)))
    return SourceSubtitlesRef(key=SOURCE_KEY, line_count=len(lines))


def activity_for(store, model: ScriptedTranslator, glossary=None) -> TranslateSubtitlesActivity:
    return TranslateSubtitlesActivity(
        store, glossary or FakeGlossary(), model.model, font_path=FONT
    )


async def run(activity, ref, geometry=None) -> SubtitleScriptRef:
    return await ActivityEnvironment().run(
        activity.translate_subtitles, SPEC, ref, INGEST, geometry
    )


def stored(store, ref: SubtitleScriptRef) -> SubtitleScript:
    return SubtitleScript.model_validate_json(store.get_bytes(ref.key, produced_by="test"))


async def test_the_script_is_stored_beside_the_source_track_and_only_its_reference_returns(
    review_store,
) -> None:
    ref = await put_track(review_store)
    model = ScriptedTranslator()
    out = await run(activity_for(review_store, model), ref)
    assert out.key == work_key(SPEC.aweme_id, 0, DOCUMENT_NAME)
    assert out.version == SCRIPT_VERSION
    script = stored(review_store, out)
    assert [item.text_vi for item in script.lines] == list(VI_FIRST_13)
    assert len(model.prompts) == 1


async def test_the_glossary_asked_is_the_one_of_the_runs_channel_and_only_terms_the_video_says(
    review_store,
) -> None:
    ref = await put_track(review_store)
    glossary = FakeGlossary(Row("叉烧肉", "thịt xá xíu", "món Quảng"), Row("火箭", "tên lửa"))
    model = ScriptedTranslator()
    await run(activity_for(review_store, model, glossary), ref)
    assert glossary.asked == [(None, "chan_1")]
    assert "叉烧肉 → thịt xá xíu (món Quảng)" in model.prompts[0]
    assert "火箭" not in model.prompts[0]


async def test_what_the_voice_says_never_reaches_the_translator(review_store) -> None:
    """The translator reads the subtitle track and the glossary; the activity has no input that
    carries the voice's text. This documents it: a transcript of the voice in the same store
    changes neither the prompt nor the result."""
    ref = await put_track(review_store)
    outcomes = []
    for voice_text in ("大家好，欢迎来到我的频道", "今天我们来看看这个新手机"):
        review_store.put_bytes(work_key(SPEC.aweme_id, 0, "transcript.json"), voice_text.encode())
        model = ScriptedTranslator()
        out = await run(activity_for(review_store, model), ref)
        assert voice_text not in model.prompts[0]
        outcomes.append((model.prompts, stored(review_store, out)))
    assert outcomes[0] == outcomes[1]


async def test_the_caption_box_follows_the_frame_and_the_collections_cover_width() -> None:
    meter = FontMeter(FONT)
    narrow = caption_box(INGEST, None, meter)
    wide = caption_box(INGEST, CoverGeometry(width_pct=100), meter)
    square = caption_box(INGEST.model_copy(update={"width": 540}), None, meter)
    assert wide.capacity_chars > narrow.capacity_chars > square.capacity_chars
    text = "x" * 3 + " " + "Hóa ra ở nhà cũng làm được hôm nay mình ra chợ mua thịt nạc vai"
    assert narrow.fits("Hóa ra ở nhà cũng làm được")
    assert not square.fits(text * 3)
    assert narrow.unshowable("Hóa ra ở nhà cũng làm được") == []
    assert set(narrow.unshowable("真没")) == {"真", "没"}


async def test_a_video_without_subtitles_stores_an_empty_script_and_asks_no_model(
    review_store,
) -> None:
    ref = await put_track(review_store, count=0)

    def never() -> None:
        raise AssertionError("no model is needed for an empty track")

    activity = TranslateSubtitlesActivity(
        review_store,
        FakeGlossary(),
        never,
        font_path=FONT,  # type: ignore[arg-type]
    )
    out = await run(activity, ref)
    assert stored(review_store, out).lines == ()


async def test_a_missing_line_after_the_repair_fails_the_run_without_a_retry(review_store) -> None:
    ref = await put_track(review_store)
    model = ScriptedTranslator([lambda ids: [translated(i) for i in ids if i != 4]])
    with pytest.raises(ApplicationError) as failed:
        await run(activity_for(review_store, model), ref)
    assert failed.value.non_retryable
    assert failed.value.type == "SubtitleTranslationFailed"
    assert "line 4" in str(failed.value)
    assert len(model.prompts) == 2  # the answer and its one repair; nothing else


async def test_a_provider_fault_stays_retryable_and_a_model_that_cannot_answer_does_not(
    review_store,
) -> None:
    ref = await put_track(review_store)

    def garbled(messages, info):
        raise UnexpectedModelBehavior("Invalid response from openai chat completions endpoint")

    def http_error(messages, info):
        raise ModelHTTPError(503, "scripted-model", "overloaded")

    for raising in (garbled, http_error):
        activity = TranslateSubtitlesActivity(
            review_store,
            FakeGlossary(),
            lambda raising=raising: FunctionModel(raising, model_name="scripted"),
            font_path=FONT,
        )
        with pytest.raises(ModelAPIError):
            await run(activity, ref)

    def not_lines(messages, info):
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name, {"lines": "nope"})])

    activity = TranslateSubtitlesActivity(
        review_store,
        FakeGlossary(),
        lambda: FunctionModel(not_lines, model_name="scripted"),
        font_path=FONT,
    )
    with pytest.raises(ApplicationError) as failed:
        await run(activity, ref)
    assert failed.value.non_retryable
    assert failed.value.type == "SubtitleTranslationFailed"


async def test_a_track_that_is_not_the_one_the_reference_says_fails_without_a_retry(
    review_store,
) -> None:
    ref = await put_track(review_store)
    wrong = SourceSubtitlesRef(key=ref.key, line_count=ref.line_count + 1)
    with pytest.raises(ApplicationError) as failed:
        await run(activity_for(review_store, ScriptedTranslator()), wrong)
    assert failed.value.non_retryable


def test_the_prompt_budget_uses_the_real_caption_capacity() -> None:
    capacity = caption_box(INGEST, None, FontMeter(FONT)).capacity_chars
    assert tr.budget_chars(3000, capacity) == min(capacity, 51)
