"""Timestamped source text read from video pixels, never translation instructions."""

from typing import Annotated

from pydantic import Field

from localization.contracts.base import Contract


class SubtitleReading(Contract):
    time_ms: Annotated[int, Field(ge=0)]
    text: Annotated[str, Field(max_length=500)]


# The most frames one read may carry. A chat service is sent at most its own
# frames_per_read of them (Muse: 32, ~1.5 s a frame; 8 take ~4 s a frame); the hybrid
# reader takes up to 256, read on the host, and asks Muse only about the unsure ones.
MAX_READ_FRAMES = 256


class SubtitleReadings(Contract):
    readings: Annotated[tuple[SubtitleReading, ...], Field(max_length=MAX_READ_FRAMES)]


class SourceEvidence(Contract):
    segment_id: Annotated[int, Field(ge=0)]
    readings: Annotated[tuple[SubtitleReading, ...], Field(max_length=8)]


class SourceEvidenceDocument(Contract):
    evidence: Annotated[tuple[SourceEvidence, ...], Field(max_length=150)]
