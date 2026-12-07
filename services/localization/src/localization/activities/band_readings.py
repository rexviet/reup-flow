"""Readings of the whole subtitle band, a frame every half second, kept beside the transcript.

`complete_transcript` reads them and keeps each batch under `subtitle-speech/`, keyed by
what was read: the reader, the source video, the frame times and the band. The source
evidence step needs the same band at moments that always lie within a quarter second of one
of these frames, so it takes the nearest kept reading instead of reading the frame again.
Nothing is kept for a video with no subtitle band, nor for a run whose transcript was
completed before the band was read whole; a kept batch read from another band (the band
the heard words were found on, see `complete_transcript._checked_band`) has another key.
"""

import hashlib
import json
from collections.abc import Sequence

PROMPT_VERSION = "subtitle-speech-2"
# The cues (from a frame every 4 s) cannot say where the lines are: a line shown for under
# a second lies between two of their frames. The whole band is read instead: a frame every
# FULL_STEP_MS, at the middle of its slot, the reader's frames_per_read frames to a request
# (READ_BATCH when it names none).
FULL_STEP_MS = 500
READ_BATCH = 8


def full_band_times(duration_ms: int) -> list[int]:
    """The middle of every FULL_STEP_MS slot of the video."""
    return list(range(FULL_STEP_MS // 2, max(1, duration_ms), FULL_STEP_MS))


def band_duration(subtitles, transcript) -> int:
    """The length of the video the band is read across: as probed with the subtitles, else
    as transcribed, else to the end of the last cue."""
    return (
        getattr(subtitles, "duration_ms", None)
        or getattr(transcript, "duration_ms", None)
        or max((c.end_ms for c in getattr(subtitles, "cues", ())), default=0)
    )


def band_plans(duration_ms: int, reader) -> list[tuple[tuple[int, int], list[int]]]:
    """((first, last), times) of each batch the whole band is read in."""
    times = full_band_times(duration_ms)
    size = getattr(reader, "frames_per_read", READ_BATCH)
    batches = [times[i : i + size] for i in range(0, len(times), size)]
    return [((batch[0], batch[-1]), batch) for batch in batches]


def readings_key(
    prefix: str,
    model_id: str,
    video_key: str,
    span: tuple[int, int],
    times: Sequence[int],
    band: tuple[int, int],
) -> str:
    """Where the readings of one batch are kept, under the transcript's directory."""
    identity = json.dumps([PROMPT_VERSION, model_id, video_key, span, times, band]).encode()
    return prefix + "subtitle-speech/" + hashlib.sha256(identity).hexdigest() + ".json"


def nearest_frame(time_ms: int) -> int:
    """The band frame nearest `time_ms`: the middle of its slot, at most half a step away."""
    return (time_ms // FULL_STEP_MS) * FULL_STEP_MS + FULL_STEP_MS // 2
