"""Every subtitle line burned into the source video, with when it shows and when it goes.

The subtitles are read for themselves, not as evidence for the speech: the band the detector
found is read every `COARSE_INTERVAL_MS` over the whole video, the frames that show the same
text are one line, and the edge of each line is narrowed by reading the frames between the
last frame that showed it and the first that did not. Pixel differences are not used: the
picture behind a subtitle moves, so every frame differs from the one before it.

A video with no detected subtitle band has no lines, and that says nothing about whether the
source shows subtitles (the detector may simply not have found the band).
"""

import asyncio
import hashlib
import json
import tempfile
from collections import Counter
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from temporalio import activity

from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import probe_duration_ms, run_blocking
from localization.activities.ingest import download_source
from localization.activities.localizer_ports import read_subtitle_document
from localization.activities.persist import put_json
from localization.activities.source_evidence import source_frame, subtitle_band
from localization.activities.synthesize import background_heartbeat
from localization.contracts import LocalizationInput, SubtitleTrack
from localization.contracts.source_evidence import SubtitleReadings
from localization.contracts.source_subtitles import (
    MAX_SUBTITLE_LINES,
    SourceSubtitleLine,
    SourceSubtitlesRef,
    SourceSubtitleTrack,
)
from localization.observability.tracing import tag_session
from localization.storage.object_store import (
    ArtifactMissingError,
    ObjectStore,
    require_work_key,
    source_video_key,
    work_key_for,
)
from localization.text.subtitle_lines import plain, same_line

PROMPT_VERSION = "source-subtitle-track-1"
DOCUMENT_NAME = "source-subtitles.json"
# One reading per half second: a subtitle line lasts a second or more, so none falls between two.
COARSE_INTERVAL_MS = 500
# Each pass halves the uncertainty of every edge: 500 -> 250 -> 125 ms.
REFINE_PASSES = 2
# Frames per vision request (the reader's limit) and requests in flight.
REQUEST_FRAMES = 8
READ_CONCURRENCY = 4
# A reading that lives for less than this is a flicker of the model, not a subtitle.
MIN_LINE_MS = 300
# The same text on both sides of a gap shorter than this is one line the reader dropped a
# frame of.
MERGE_GAP_MS = 300

# Reads the band at each time and answers the text there ("" for none); every time asked.
Read = Callable[[Sequence[int]], Awaitable[dict[int, str]]]


@dataclass
class _Run:
    first: int
    last: int
    texts: Counter = field(default_factory=Counter)

    @property
    def text(self) -> str:
        """The longest reading (a typed-out line is complete last), the commonest among equals."""
        return max(self.texts, key=lambda t: (len(plain(t)), self.texts[t]))


@dataclass
class _Edge:
    """Where a line starts or ends: after `lo` (read as on the left) and before `hi` (read as on
    the right). `left`/`right` are the texts either side; None is "no subtitle"."""

    lo: int
    hi: int
    left: str | None
    right: str | None

    def narrow(self, middle: str) -> None:
        if self.left is not None and same_line(middle, self.left):
            self.lo = (self.lo + self.hi) // 2
        elif self.right is not None and same_line(middle, self.right):
            self.hi = (self.lo + self.hi) // 2
        elif self.left is None:
            self.lo = (self.lo + self.hi) // 2
        else:
            self.hi = (self.lo + self.hi) // 2

    @property
    def at(self) -> int:
        return (self.lo + self.hi) // 2


def coarse_times(duration_ms: int) -> list[int]:
    return list(range(0, max(duration_ms, 1), COARSE_INTERVAL_MS))


def _runs(frames: Sequence[tuple[int, str]]) -> list[_Run]:
    runs: list[_Run] = []
    previous = ""
    for index, (_, text) in enumerate(frames):
        if not plain(text):
            previous = ""
            continue
        current = runs[-1] if runs else None
        continues = (
            current is not None
            and current.last == index - 1
            and (same_line(text, previous) or same_line(text, current.text))
        )
        if continues:
            current.last = index
        else:
            current = _Run(first=index, last=index)
            runs.append(current)
        current.texts[text] += 1
        previous = text
    return runs


def _edges(runs: Sequence[_Run], times: Sequence[int], duration_ms: int):
    """The start and end edge of every run; a run that begins the very frame the previous one
    ends shares one edge with it. A run on the first frame starts at 0 (no edge)."""
    starts: list[_Edge | None] = []
    ends: list[_Edge] = []
    for k, run in enumerate(runs):
        shared = k > 0 and runs[k - 1].last + 1 == run.first
        if shared:
            starts.append(ends[-1])
        elif run.first == 0:
            starts.append(None)
        else:
            starts.append(_Edge(times[run.first - 1], times[run.first], None, run.text))
        if run.last == len(times) - 1:
            # Still on screen at the last frame: it runs to the end, nothing to narrow.
            ends.append(_Edge(duration_ms, duration_ms, run.text, None))
        elif k + 1 < len(runs) and runs[k + 1].first == run.last + 1:
            ends.append(_Edge(times[run.last], times[run.last + 1], run.text, runs[k + 1].text))
        else:
            ends.append(_Edge(times[run.last], times[run.last + 1], run.text, None))
    return starts, ends


@dataclass
class _Line:
    start: int
    end: int
    texts: Counter

    @property
    def text(self) -> str:
        return max(self.texts, key=lambda t: (len(plain(t)), self.texts[t]))


def clean_lines(lines: Sequence[_Line], duration_ms: int) -> list[_Line]:
    """Flickers dropped, then the same text across a short gap joined (so a flicker inside one
    line leaves one line), ends inside the video, no overlap."""
    solid = [line for line in lines if line.end - line.start >= MIN_LINE_MS]
    merged: list[_Line] = []
    for line in sorted(solid, key=lambda x: (x.start, x.end)):
        last = merged[-1] if merged else None
        if (
            last is not None
            and line.start - last.end < MERGE_GAP_MS
            and same_line(line.text, last.text)
        ):
            last.end = max(last.end, line.end)
            last.texts += line.texts
        else:
            merged.append(_Line(line.start, line.end, Counter(line.texts)))
    kept: list[_Line] = []
    for line in merged:
        line.end = min(line.end, duration_ms)
        if kept:
            line.start = max(line.start, kept[-1].end)
        if line.end - line.start >= MIN_LINE_MS:
            kept.append(line)
    return kept


async def read_lines(read: Read, duration_ms: int) -> list[SourceSubtitleLine]:
    """The subtitle lines of a `duration_ms` video, read through `read`, in time order."""
    times = coarse_times(duration_ms)
    seen = await read(times)
    frames = [(t, " ".join(seen[t].split())) for t in times]
    runs = _runs(frames)
    starts, ends = _edges(runs, times, duration_ms)
    edges = {id(e): e for e in (*starts, *ends) if e is not None}.values()
    for _ in range(REFINE_PASSES):
        open_edges = [e for e in edges if e.hi - e.lo > 1]
        middles = sorted({(e.lo + e.hi) // 2 for e in open_edges})
        if not middles:
            break
        answers = await read(middles)
        for edge in open_edges:
            edge.narrow(" ".join(answers[(edge.lo + edge.hi) // 2].split()))
    lines = [
        _Line(0 if start is None else start.at, end.at, run.texts)
        for run, start, end in zip(runs, starts, ends, strict=True)
    ]
    cleaned = clean_lines(lines, duration_ms)
    return [
        SourceSubtitleLine(id=i, start_ms=line.start, end_ms=line.end, text_zh=line.text)
        for i, line in enumerate(cleaned)
    ][:MAX_SUBTITLE_LINES]


class ReadSourceSubtitlesActivity:
    def __init__(self, store: ObjectStore, reader) -> None:
        """`reader` reads subtitles from frames (`VisionOcr.read_subtitles`)."""
        self._store = store
        self._reader = reader

    @activity.defn(name="read_source_subtitles")
    async def read_source_subtitles(
        self, spec: LocalizationInput, subtitles: SubtitleTrack
    ) -> SourceSubtitlesRef:
        """Every subtitle line of the source video, stored beside the subtitle document."""
        tag_session(spec.aweme_id)
        require_work_key(spec, subtitles.subtitle_key)
        doc = await asyncio.to_thread(read_subtitle_document, self._store, subtitles.subtitle_key)
        band = subtitle_band(doc)
        key = work_key_for(spec, 0, DOCUMENT_NAME)
        lines: list[SourceSubtitleLine] = []
        if band is not None:
            lines = await self._read(spec, doc.duration_ms, band, key)
        track = SourceSubtitleTrack(subtitle_key=subtitles.subtitle_key, lines=tuple(lines))
        await asyncio.to_thread(put_json, self._store, key, track)
        activity.logger.info("%d source subtitle line(s) read", len(lines))
        return SourceSubtitlesRef(key=key, line_count=len(lines))

    async def _read(self, spec, known_duration_ms, band, key) -> list[SourceSubtitleLine]:
        video_key = source_video_key(spec)
        prefix = key.rsplit("/", 1)[0] + "/source-subtitles-readings/"
        with provider_errors(), tempfile.TemporaryDirectory(prefix="source-subtitles-") as temp:
            root = Path(temp)
            video = root / "source.mp4"
            await run_blocking(download_source, self._store, video_key, video)
            duration_ms = known_duration_ms or await run_blocking(probe_duration_ms, video)
            semaphore = asyncio.Semaphore(READ_CONCURRENCY)

            async def read_request(times: Sequence[int]) -> SubtitleReadings:
                identity = json.dumps(
                    [PROMPT_VERSION, self._reader.model_id, video_key, list(times), band]
                ).encode()
                cache = prefix + hashlib.sha256(identity).hexdigest() + ".json"
                try:
                    cached = await asyncio.to_thread(
                        self._store.get_bytes, cache, produced_by="read_source_subtitles"
                    )
                except ArtifactMissingError:
                    pass
                else:
                    return SubtitleReadings.model_validate_json(cached)
                async with semaphore:
                    samples = [
                        (t, await run_blocking(source_frame, video, t, root / f"{t}.jpg", band))
                        for t in times
                    ]
                    result = await self._reader.read_subtitles(samples)
                await asyncio.to_thread(
                    self._store.put_immutable_bytes, cache, result.model_dump_json().encode()
                )
                return result

            async def read(times: Sequence[int]) -> dict[int, str]:
                batches = [
                    times[i : i + REQUEST_FRAMES] for i in range(0, len(times), REQUEST_FRAMES)
                ]
                results = await asyncio.gather(
                    *(read_request(b) for b in batches), return_exceptions=True
                )
                for result in results:
                    if isinstance(result, BaseException):
                        raise result
                return {r.time_ms: r.text for result in results for r in result.readings}

            async with background_heartbeat():
                return await read_lines(read, duration_ms)
