"""The subtitle track: what is burned into the source video, and its Vietnamese translation.

It is a track of its own, never derived from the dubbing voice's text. Lines are numbered from
zero in time order and one source line has exactly one translated line.
"""

from typing import Annotated, Literal

from pydantic import Field, model_validator

from localization.contracts.base import Contract
from localization.contracts.geometry import NonNegativeInt
from localization.contracts.ids import StorageKey

# A video of about an hour; longer ones are translated in windows (see the translator).
MAX_SUBTITLE_LINES = 1000


class SourceSubtitleLine(Contract):
    id: NonNegativeInt
    start_ms: NonNegativeInt
    end_ms: NonNegativeInt
    text_zh: Annotated[str, Field(max_length=500)]

    @model_validator(mode="after")
    def _timing(self) -> "SourceSubtitleLine":
        if self.end_ms <= self.start_ms:
            raise ValueError("line ends before it starts")
        return self


class SourceSubtitleTrack(Contract):
    """Every subtitle line read from the video. `subtitle_key` is the subtitle document
    (the band the lines were read from): a track made from another band is stale."""

    subtitle_key: StorageKey
    lines: Annotated[tuple[SourceSubtitleLine, ...], Field(max_length=MAX_SUBTITLE_LINES)]

    @model_validator(mode="after")
    def _ordered(self) -> "SourceSubtitleTrack":
        for index, line in enumerate(self.lines):
            if line.id != index:
                raise ValueError("lines must be numbered from 0 in time order")
        for before, after in zip(self.lines, self.lines[1:], strict=False):
            if after.start_ms < before.end_ms:
                raise ValueError("lines overlap")
        return self


SubtitleStatus = Literal["translated", "inferred", "unresolved"]


def check_subtitle_line(status: str, text_vi: str, reason: str | None) -> None:
    """The rules of a translated subtitle line, shared by the script and the project's cues."""
    has_reason = reason is not None and reason.strip() != ""
    if status == "translated":
        if not text_vi.strip():
            raise ValueError("translated line needs text")
        if reason is not None:
            raise ValueError("a translated line carries no reason")
    elif status == "inferred":
        if not text_vi.strip():
            raise ValueError("inferred line needs text")
        if not has_reason:
            raise ValueError("inferred line needs a reason")
    else:
        if text_vi != "":
            raise ValueError("unresolved line must be empty")
        if not has_reason:
            raise ValueError("unresolved line needs a reason")


class SubtitleScriptLine(Contract):
    id: NonNegativeInt
    text_vi: Annotated[str, Field(max_length=1000)]
    status: SubtitleStatus
    reason: Annotated[str, Field(min_length=1, max_length=500)] | None = None

    @model_validator(mode="after")
    def _rules(self) -> "SubtitleScriptLine":
        check_subtitle_line(self.status, self.text_vi, self.reason)
        return self


class SubtitleScript(Contract):
    lines: Annotated[tuple[SubtitleScriptLine, ...], Field(max_length=MAX_SUBTITLE_LINES)]

    @model_validator(mode="after")
    def _unique(self) -> "SubtitleScript":
        if len({line.id for line in self.lines}) != len(self.lines):
            raise ValueError("a subtitle line was translated twice")
        return self


class SourceSubtitlesRef(Contract):
    key: StorageKey
    line_count: NonNegativeInt


class SubtitleScriptRef(Contract):
    key: StorageKey
    version: NonNegativeInt


class SubTrack(Contract):
    """What the workflow hands to the project build: both references, or neither when the
    video has no burned-in subtitle (no Vietnamese subtitle then)."""

    source: SourceSubtitlesRef | None = None
    script: SubtitleScriptRef | None = None

    @model_validator(mode="after")
    def _both_or_neither(self) -> "SubTrack":
        if (self.source is None) != (self.script is None):
            raise ValueError("a sub track has both or neither of its references")
        return self
