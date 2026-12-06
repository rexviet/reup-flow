"""Translates the burned-in subtitle track of a video into Vietnamese subtitles.

The track `read_source_subtitles` stored is translated as a whole (see
`agents/subtitle_translator`), measured against the caption box the project will draw:
the font, the frame, the collection's cover width. The result is stored beside the source
track and only its reference travels through Temporal.

A model failure that asking again cannot fix (a line the model never answered, an answer that
will not parse) ends the run without a retry; a provider failure is retried by Temporal as
usual.
"""

import asyncio
from collections.abc import Callable, Sequence
from typing import Protocol

from pydantic_ai.exceptions import ModelAPIError, UnexpectedModelBehavior, UsageLimitExceeded
from pydantic_ai.models import Model
from pydantic_ai.models.wrapper import WrapperModel
from temporalio import activity
from temporalio.exceptions import ApplicationError

from localization.activities.cover_geometry import CoverGeometry
from localization.activities.layout_captions import FontMeter, caption_px, fit
from localization.activities.persist import put_json
from localization.activities.synthesize import background_heartbeat
from localization.agents import subtitle_translator as translator
from localization.contracts import IngestResult, LocalizationInput
from localization.contracts.source_subtitles import (
    SourceSubtitlesRef,
    SourceSubtitleTrack,
    SubtitleScript,
    SubtitleScriptRef,
)
from localization.observability.tracing import tag_session
from localization.storage.object_store import ObjectStore, require_work_key, work_key_for
from localization.text.safety import normalise

DOCUMENT_NAME = "subtitle-script.v1.json"
SCRIPT_VERSION = 1
# The caption box's padding on each side (see `project_html`).
BOX_PADDING_PX = 16
# A typical Vietnamese sentence: its average advance sets how many characters fill a line.
SAMPLE_TEXT = "Chúng ta cùng làm món này nhé, rất đơn giản"
FAILED = "SubtitleTranslationFailed"


class ProviderFaults(WrapperModel):
    """The provider's own malformed replies (an HTTP 200 without choices, an empty answer) reach
    the agent as `UnexpectedModelBehavior`, the same type it raises when the model keeps
    breaking the output format. Only the second is final; a reply the provider garbled is asked
    again, so it leaves the model as a retryable `ModelAPIError`."""

    async def request(self, messages, model_settings, model_request_parameters):
        try:
            return await super().request(messages, model_settings, model_request_parameters)
        except UnexpectedModelBehavior as exc:
            raise ModelAPIError(
                self.model_name, f"the provider's reply was unusable: {exc}"
            ) from exc


class GlossaryTerm(Protocol):
    term_zh: str
    term_vi: str
    note: str | None


class Glossary(Protocol):
    async def lookup(
        self, *, collection_id: str | None, channel_id: str, terms: list[str] | None
    ) -> Sequence[GlossaryTerm]: ...


def caption_box(ingest: IngestResult, geometry: CoverGeometry | None, meter: FontMeter):
    """The caption box `project_html` draws for this frame: a caption widens its own box up to
    90% of the frame (or the collection's width when that is wider), at the font size of the
    frame's height, and may use two lines."""
    geometry = geometry or CoverGeometry()
    wide = 90 if geometry.width_pct is None else max(90, geometry.width_pct)
    width = ingest.width * wide / 100 - BOX_PADDING_PX
    px = geometry.font_px(ingest.height, caption_px(ingest.height))
    per_char = meter.width(SAMPLE_TEXT, px) / len(SAMPLE_TEXT)
    return translator.Caption(
        fits=lambda text: fit(text, meter, width, px) is not None,
        unshowable=meter.missing_chars,
        capacity_chars=int(2 * width / per_char),
    )


class TranslateSubtitlesActivity:
    def __init__(
        self,
        store: ObjectStore,
        glossary: Glossary,
        model: Callable[[], Model],
        *,
        font_path: str,
    ) -> None:
        """`model` builds the chat model on first use; `font_path` is the project's caption font."""
        self._store = store
        self._glossary = glossary
        self._model = model
        self._meter = FontMeter(font_path)

    async def _terms(self, spec: LocalizationInput, text: str) -> list[translator.Term]:
        spoken = normalise(text)
        rows = await self._glossary.lookup(
            collection_id=spec.collection.id if spec.collection else None,
            channel_id=spec.channel_id,
            terms=None,
        )
        return [
            translator.Term(term_zh=r.term_zh, term_vi=r.term_vi, note=r.note)
            for r in rows
            if (needle := normalise(r.term_zh.strip())) and needle in spoken
        ]

    @activity.defn(name="translate_subtitles")
    async def translate_subtitles(
        self,
        spec: LocalizationInput,
        source: SourceSubtitlesRef,
        ingest: IngestResult,
        geometry: CoverGeometry | None,
    ) -> SubtitleScriptRef:
        """The Vietnamese subtitle of every line of the source track, stored beside it."""
        tag_session(spec.aweme_id)
        require_work_key(spec, source.key)
        track = SourceSubtitleTrack.model_validate_json(
            await asyncio.to_thread(
                self._store.get_bytes, source.key, produced_by="read_source_subtitles"
            )
        )
        if len(track.lines) != source.line_count:
            raise ApplicationError(
                f"the source track has {len(track.lines)} line(s), not {source.line_count}",
                type=FAILED,
                non_retryable=True,
            )
        script = SubtitleScript(lines=())
        if track.lines:
            terms = await self._terms(spec, " ".join(line.text_zh for line in track.lines))
            model = ProviderFaults(self._model())
            ask = translator.build_agent(model)
            repair = translator.build_agent(
                model, name=translator.REPAIR_NAME, instructions=translator.REPAIR_INSTRUCTIONS
            )
            caption = caption_box(ingest, geometry, self._meter)
            try:
                async with background_heartbeat():
                    script = await translator.translate(ask, repair, track.lines, terms, caption)
            except (
                translator.TranslationFailed,
                UnexpectedModelBehavior,
                UsageLimitExceeded,
            ) as exc:
                raise ApplicationError(
                    translator.failure(exc), type=FAILED, non_retryable=True
                ) from None
        key = work_key_for(spec, 0, DOCUMENT_NAME)
        await asyncio.to_thread(put_json, self._store, key, script)
        activity.logger.info(
            "%d subtitle line(s) translated, %d unresolved",
            len(script.lines),
            sum(1 for line in script.lines if line.status == "unresolved"),
        )
        return SubtitleScriptRef(key=key, version=SCRIPT_VERSION)
