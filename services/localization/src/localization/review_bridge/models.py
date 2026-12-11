"""Closed browser commands and durable worker request references."""

from typing import Annotated

from pydantic import Field, model_validator

from localization.contracts.base import Contract
from localization.contracts.review_project import RevisionId

RequestId = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{16,64}$")]


class SaveCue(Contract):
    expectedRevision: RevisionId
    headETag: Annotated[str, Field(min_length=1, max_length=200)]
    text: Annotated[str, Field(max_length=4000)]
    start_ms: Annotated[int, Field(strict=True, ge=0)]
    end_ms: Annotated[int, Field(strict=True, gt=0)]

    @model_validator(mode="after")
    def timing(self):
        if self.start_ms >= self.end_ms:
            raise ValueError("start must precede end")
        return self


class RevoiceCue(Contract):
    requestId: RequestId
    cueId: Annotated[int, Field(strict=True, ge=0)]
    baseRevision: RevisionId


# A batch is one revision and one mix, however many lines it carries.
MAX_BATCH = 500
CueId = Annotated[int, Field(strict=True, ge=0)]


class CueEdit(Contract):
    cueId: CueId
    text: Annotated[str, Field(max_length=4000)]
    start_ms: Annotated[int, Field(strict=True, ge=0)]
    end_ms: Annotated[int, Field(strict=True, gt=0)]

    @model_validator(mode="after")
    def timing(self):
        if self.start_ms >= self.end_ms:
            raise ValueError("start must precede end")
        return self


class SaveAndRevoice(Contract):
    """The lines a reviewer changed: saved as one revision, then revoiced as one."""

    requestId: RequestId
    expectedRevision: RevisionId
    headETag: Annotated[str, Field(min_length=1, max_length=200)]
    edits: Annotated[tuple[CueEdit, ...], Field(min_length=1, max_length=MAX_BATCH)]

    @model_validator(mode="after")
    def distinct(self):
        if len({e.cueId for e in self.edits}) != len(self.edits):
            raise ValueError("a cue is edited twice")
        return self


class RevoiceCues(Contract):
    """The durable command of a batch revoice: the lines, on the revision they were saved in."""

    requestId: RequestId
    cueIds: Annotated[tuple[CueId, ...], Field(min_length=1, max_length=MAX_BATCH)]
    baseRevision: RevisionId


def kept_original(cue) -> bool:
    """A sung line: shown as a caption over the original singing, never voiced. The run
    leaves it without a voice and with the text it was made with; a line a reviewer has
    since typed into is not one (its text no longer is what was spoken)."""
    return cue.clip is None and bool(cue.text_vi.strip()) and cue.text_vi == cue.spoken_text


def overruns(cue) -> bool:
    """The voice file runs past the caption's end (its silent tail included)."""
    return (
        cue.clip is not None
        and cue.audio_start_ms + cue.audio_duration_ms / cue.stretch_ratio > cue.end_ms + 1
    )


def mismatch(cue) -> bool:
    if kept_original(cue) or (cue.clip is None and not cue.text_vi.strip()):
        return False
    return (
        cue.text_vi != cue.spoken_text
        or bool(cue.text_vi.strip()) != (cue.clip is not None)
        or (cue.clip is not None and cue.start_ms != cue.audio_start_ms)
        or overruns(cue)
    )


def only_overruns(cue) -> bool:
    """The line is out of step only because its voice file is longer than the caption."""
    return overruns(cue) and not mismatch(cue.model_copy(update={"end_ms": 10**12}))
