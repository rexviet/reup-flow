"""Burned-in subtitles are the words of the transcript wherever the video shows them.

The speech-to-text hears only what the vocals carry, and it mishears: a short line under
music came back as another language's word, and the line was translated from that. A
video that burns in its subtitles shows what is said, so the whole subtitle band is read,
a frame every half second, and every line read there is the text of the segment it is
spoken in: the segment the line shares the most time with. Lines read across two heard
segments make them one; a heard segment showing several lines (a second speaker cutting
in) becomes one segment per line. A segment no line is shown in keeps what was heard,
marked `source = "heard"`: the video shows its dialogue, so speech it does not show is a
shout, a laugh, talk in the background or a song, and is never dubbed (see
assemble_script). A line shown while nobody is heard (a quiet voice, a line the provider
dropped) becomes a segment with `source = "subtitle"`, translated, captioned and dubbed
like the dialogue around it. The result is a new transcript document beside the first;
the first is kept.
"""

import asyncio
import difflib
import hashlib
import json
import re
import statistics
import tempfile
import unicodedata
from collections import Counter
from collections.abc import Sequence
from pathlib import Path

from temporalio import activity

from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import run_blocking
from localization.activities.ingest import download_source
from localization.activities.localizer_ports import read_subtitle_document, read_transcript_document
from localization.activities.persist import put_json
from localization.activities.source_evidence import source_frame, subtitle_band
from localization.activities.synthesize import background_heartbeat
from localization.contracts import (
    LocalizationInput,
    SttSegment,
    SubtitleCue,
    SubtitleTrack,
    Transcript,
    TranscriptDocument,
)
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.observability.tracing import tag_session
from localization.storage.object_store import (
    ArtifactMissingError,
    ObjectStore,
    require_work_key,
    source_video_key,
    work_key_for,
)

PROMPT_VERSION = "subtitle-speech-2"
# Kept for the sampling evaluation (`eval/subtitle_sampling_gepa.py`), which measures the
# earlier way of reading only where nobody speaks: a stretch shorter than MIN_GAP_MS
# between two spoken lines is the pause between them, and frames were read EDGE_MS inside.
MIN_GAP_MS = 1500
EDGE_MS = 300
# Spans read at once: each is a few ffmpeg seeks and one vision request.
READ_CONCURRENCY = 4
DOCUMENT_NAME = "transcript.subtitles.json"
# The cues (from a frame every 4 s) cannot say where the lines are: a line shown for under
# a second lies between two of their frames. The whole band is read instead: a frame every
# FULL_STEP_MS, at the middle of its slot, the reader's frames_per_read frames to a request
# (READ_BATCH when it names none).
FULL_STEP_MS = 500
READ_BATCH = 8
# Two readings are one line misread when at least this alike: one wrong character in a
# line of five. Lines that follow each other share words far more often than that
# (0.6 for two lines of one real dialogue), so the neighbour test's ratio would merge them.
SAME_READING_RATIO = 0.8
# A heard segment with no line of its own is part of the line it shares the most time
# with when that line covers at least this share of it: the speech-to-text cut one line
# in two.
SAME_LINE_COVER = 0.5
# A subtitle often shows a little after its line is said, or a little before: a line that
# shares no time with any spoken segment belongs to the nearest spoken segment with no line
# of its own when they are at most one frame step apart: further, and a line nobody says
# next to a segment the subtitle does not show would take that segment's words.
# 7713484016625079227 showed "真的假的" 140 ms after its 640 ms segment ended.
SUBTITLE_LAG_MS = FULL_STEP_MS
# A subtitle line inside a heard segment gets a line of its own only with at least this
# much time: shorter, it is said together with the line before.
MIN_PIECE_MS = 300

_NOT_TEXT = re.compile(r"[\W_]+")
_HAN = re.compile(r"[\u4e00-\u9fff]")

# Before the whole band is read, it is checked against what is heard: the first PROBES
# segments heard with at least PROBE_MIN_HAN Chinese characters are looked for in the band,
# a little into each (a subtitle shows 0.2-0.3 s after its words start). One of them found
# there confirms the band. None found, the whole frame is scanned at the same moments and
# the row where they are found is read instead (the band can be a disclaimer or a title
# that stays on screen: one series showed its dialogue far above a footer disclaimer). Not
# found anywhere, the screen cannot be trusted to show the dialogue and the transcript stays
# as it was heard. Fewer than MIN_PROBES such segments (speech in another language) leave
# the band as detected.
PROBES = 6
MIN_PROBES = 2
PROBE_MIN_HAN = 2
PROBE_INTO_MS = 600
# A reading shows a heard segment when it shares at least this many of its Chinese
# characters, and at least this share of them (speech-to-text mishears a few).
SHOWS_MIN_SHARED = 2
SHOWS_MIN_SHARE = 0.3
# A line found by scanning the whole frame counts only at this confidence.
SCAN_MIN_SCORE = 0.8


def uncovered_spans(
    cues: Sequence[SubtitleCue], segments: Sequence[SttSegment], min_ms: int = MIN_GAP_MS
) -> list[tuple[int, int]]:
    """The stretches, `min_ms` or longer, during which a subtitle is on screen and no
    segment is spoken; in time order."""
    spoken = sorted((s.start_ms, s.end_ms) for s in segments)
    spans: list[tuple[int, int]] = []
    for cue in sorted(cues, key=lambda c: (c.start_ms, c.end_ms)):
        cursor = cue.start_ms
        for start, end in spoken:
            if end <= cursor or start >= cue.end_ms:
                continue
            if start > cursor:
                spans.append((cursor, start))
            cursor = max(cursor, end)
        if cue.end_ms > cursor:
            spans.append((cursor, cue.end_ms))
    return [(a, b) for a, b in spans if b - a >= min_ms]


def _plain(text: str) -> str:
    return _NOT_TEXT.sub("", unicodedata.normalize("NFKC", text)).lower()


def _no_words(text: str) -> bool:
    """A reading of dashes or marks only (a dash "——" is often read as "一一"): the band
    shows no line, so nobody's speech is covered by it."""
    return not _plain(text).replace("一", "")


def _alike(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, _plain(a), _plain(b)).ratio()


def _han(text: str) -> Counter:
    return Counter(_HAN.findall(text))


def shows(reading: str, heard: str) -> bool:
    """Whether a reading of the screen shows the words of a heard segment."""
    said = _han(heard)
    shared = sum((said & _han(reading)).values())
    return shared >= SHOWS_MIN_SHARED and shared >= SHOWS_MIN_SHARE * sum(said.values())


def probe_segments(doc: TranscriptDocument) -> list[SttSegment]:
    """The first heard segments the band is checked against (see PROBES)."""
    heard = [
        s
        for s in doc.segments
        if s.source == "speech"
        and s.kind == "speech"
        and len(_HAN.findall(s.text)) >= PROBE_MIN_HAN
    ]
    return heard[:PROBES]


def probe_time(segment: SttSegment) -> int:
    return segment.start_ms + min(PROBE_INTO_MS, (segment.end_ms - segment.start_ms) // 2)


def band_of_rows(rows: Sequence[tuple[int, int]], frame_height: int) -> tuple[int, int]:
    """The band (top, height) around the rows (top, bottom) a line was found on, padded as
    `subtitle_band` pads a detected region."""
    top = round(statistics.median(a for a, _ in rows))
    bottom = round(statistics.median(b for _, b in rows))
    padding = max(16, (bottom - top) // 2)
    start = max(0, top - padding)
    return (start, min(frame_height, bottom + padding) - start)


def full_band_times(duration_ms: int) -> list[int]:
    """The middle of every FULL_STEP_MS slot of the video."""
    return list(range(FULL_STEP_MS // 2, max(1, duration_ms), FULL_STEP_MS))


def lines_from_readings(
    readings: Sequence[SubtitleReading], duration_ms: int
) -> list[tuple[int, int, str]]:
    """(start, end, text) of each line read across the whole video, in order. A line runs
    from the first frame it is read on to the frame after its last, within the video: only
    time it is known to be on screen, never time the line before may still hold. A blank
    frame, or one showing only dashes or marks, ends it; a reading close enough to it (one
    misread character) continues it."""
    lines: list[list] = []
    current: list | None = None
    for reading in sorted(readings, key=lambda r: r.time_ms):
        text = " ".join(reading.text.split())
        if not text or _no_words(text):
            current = None
            continue
        if current is not None and _alike(text, current[2]) >= SAME_READING_RATIO:
            current[1] = reading.time_ms
            continue
        current = [reading.time_ms, reading.time_ms, text]
        lines.append(current)
    return [(first, min(duration_ms, last + FULL_STEP_MS), text) for first, last, text in lines]


def _shared(a: tuple[int, int], b: tuple[int, int]) -> int:
    return max(0, min(a[1], b[1]) - max(a[0], b[0]))


def _gap(a: tuple[int, int], b: tuple[int, int]) -> int:
    return max(0, b[0] - a[1], a[0] - b[1])


def _read_again(lines: Sequence[tuple[int, int, str]], k: int, spoken: set[int]) -> bool:
    """Whether line `k` is the line just before it read again, or the line just after it
    when that one is spoken (an unspoken run keeps its first line). Only punctuation and
    spacing may differ: added words make a new line even when it shares a name."""
    return any(
        0 <= j < len(lines) and _plain(lines[k][2]) == _plain(lines[j][2])
        for j in (k - 1, k + 1)
        if j < k or j in spoken
    )


def _split(
    span: tuple[int, int], shown: Sequence[tuple[int, int, str]]
) -> list[tuple[int, int, str]]:
    """(start, end, text) of each subtitle line shown in one heard segment, as a line of its
    own: one heard stretch often holds two speakers (a short reply cutting in), and each
    subtitle line is said, captioned and dubbed at its own time. A line takes over from the
    one before half a frame step before it was first read (it appeared between that frame
    and the one before); the first starts with the segment and the last ends with it. A
    line too close to the one before to have time of its own is said with it."""
    pieces: list[list] = []
    for first, _last, text in shown:
        if not pieces:
            pieces.append([span[0], span[1], text])
            continue
        start = max(span[0], first - FULL_STEP_MS // 2)
        if start - pieces[-1][0] < MIN_PIECE_MS or span[1] - start < MIN_PIECE_MS:
            pieces[-1][2] += " " + text
        else:
            pieces.append([start, span[1], text])
    for this, after in zip(pieces, pieces[1:], strict=False):
        this[1] = after[0]
    return [(a, b, text) for a, b, text in pieces]


def with_screen_text(
    doc: TranscriptDocument, lines: Sequence[tuple[int, int, str]]
) -> TranscriptDocument:
    """`doc` with the words of the subtitle `lines` in place of what was heard.

    Each line belongs to the spoken segment it shares the most time with, or, sharing time
    with none, to the nearest spoken segment with no line within SUBTITLE_LAG_MS; a segment with
    lines says them, in order, in place of its heard text. A segment with none that a line
    covers for at least SAME_LINE_COVER of its time is the rest of that line, cut off by the
    speech-to-text, and joins the segment the line belongs to. A segment showing several
    lines is split into one segment per line (see `_split`). A segment no line is shown
    in keeps what was heard, marked `source = "heard"` when any line was read at all. Sung
    segments are left as they are: their lyrics are read on their own. A line no spoken
    segment shares time with becomes a subtitle segment, unless it is the line next to it
    read again (SAME_LINE_RATIO): it would be dubbed twice. A segment says a line read
    again only once. All in time order, numbered by position."""
    spoken = [i for i, s in enumerate(doc.segments) if s.kind != "singing"]
    span = {i: (doc.segments[i].start_ms, doc.segments[i].end_ms) for i in spoken}
    owned: dict[int, list[int]] = {}
    owner: dict[int, int] = {}
    unspoken: list[tuple[int, int, str]] = []
    for k, line in enumerate(lines):
        best = max(spoken, key=lambda i: _shared(span[i], line[:2]), default=None)
        if best is not None and _shared(span[best], line[:2]) > 0:
            owner[k] = best
    lineless = [i for i in spoken if i not in set(owner.values())]
    for k, line in enumerate(lines):
        if k in owner:
            continue
        near = min(lineless, key=lambda i: _gap(span[i], line[:2]), default=None)
        if near is not None and _gap(span[near], line[:2]) <= SUBTITLE_LAG_MS:
            owner[k] = near
            lineless.remove(near)
    for k, line in enumerate(lines):
        if k not in owner:
            if not _read_again(lines, k, set(owner)):
                unspoken.append(line)
            continue
        best = owner[k]
        mine = owned.setdefault(best, [])
        if all(_alike(line[2], lines[j][2]) < SAME_READING_RATIO for j in mine):
            mine.append(k)
    for i in spoken:
        if i in owned:
            continue
        start, end = span[i]
        cover = max(range(len(lines)), key=lambda k: _shared(span[i], lines[k][:2]), default=None)
        if (
            cover is not None
            and cover in owner
            and _shared(span[i], lines[cover][:2]) >= SAME_LINE_COVER * max(1, end - start)
        ):
            host = owner[cover]
            span[host] = (min(span[host][0], start), max(span[host][1], end))
            span[i] = None  # type: ignore[assignment]
    kept: list[SttSegment] = []
    for i, segment in enumerate(doc.segments):
        if i not in span:
            kept.append(segment)
        elif span[i] is not None:
            pieces = _split(span[i], [lines[k] for k in owned.get(i, [])])
            if not pieces:
                update = {"start_ms": span[i][0], "end_ms": span[i][1]}
                if lines:
                    update["source"] = "heard"
                kept.append(segment.model_copy(update=update))
            for start, end, text in pieces:
                kept.append(
                    segment.model_copy(update={"start_ms": start, "end_ms": end, "text": text})
                )
    extra = [
        SttSegment(id=0, start_ms=a, end_ms=b, text=text, language=doc.language, source="subtitle")
        for a, b, text in unspoken
    ]
    ordered = sorted([*kept, *extra], key=lambda s: (s.start_ms, s.end_ms))
    return doc.model_copy(
        update={"segments": tuple(s.model_copy(update={"id": i}) for i, s in enumerate(ordered))}
    )


class CompleteTranscriptActivity:
    def __init__(self, store: ObjectStore, reader, locator=None) -> None:
        """`reader` reads subtitles from frames (`VisionOcr.read_subtitles`). `locator`
        reads every line of a whole frame with its box (`HostOcr.read`); without one the
        detected band is read unchecked."""
        self._store = store
        self._reader = reader
        self._locator = locator

    @activity.defn(name="complete_transcript")
    async def complete_transcript(
        self, spec: LocalizationInput, transcript: Transcript, subtitles: SubtitleTrack
    ) -> Transcript:
        """The transcript in the words of the burned-in subtitles (see the module);
        `transcript` itself when the video shows none."""
        tag_session(spec.aweme_id)
        require_work_key(spec, transcript.transcript_key)
        require_work_key(spec, subtitles.subtitle_key)
        doc = await asyncio.to_thread(
            read_transcript_document, self._store, transcript.transcript_key
        )
        subs = await asyncio.to_thread(read_subtitle_document, self._store, subtitles.subtitle_key)
        band = subtitle_band(subs)
        if band is None:
            return transcript
        if self._locator is not None:
            band = await self._checked_band(spec, doc, subs, band)
            if band is None:
                return transcript
        duration = (
            subs.duration_ms or doc.duration_ms or max((c.end_ms for c in subs.cues), default=0)
        )
        times = full_band_times(duration)
        size = getattr(self._reader, "frames_per_read", READ_BATCH)
        batches = [times[i : i + size] for i in range(0, len(times), size)]
        plans = [((batch[0], batch[-1]), batch) for batch in batches]
        results = await self._read(spec, transcript, band, plans)
        readings = [r for result in results for r in result.readings]
        return await self._commit(spec, transcript, doc, lines_from_readings(readings, duration))

    async def _checked_band(self, spec, doc, subs, band) -> tuple[int, int] | None:
        """The band to read, checked against what is heard (see PROBES): the detected one,
        the row the heard words were found on, or None when they are found nowhere."""
        probes = probe_segments(doc)
        if len(probes) < MIN_PROBES:
            return band
        times = [probe_time(s) for s in probes]
        with provider_errors(), tempfile.TemporaryDirectory(prefix="subtitle-check-") as temp:
            root = Path(temp)
            video = root / "source.mp4"
            async with background_heartbeat():
                await run_blocking(download_source, self._store, source_video_key(spec), video)
                samples = [
                    (t, await run_blocking(source_frame, video, t, root / f"b{t}.jpg", band))
                    for t in times
                ]
                read = await self._reader.read_subtitles(samples)
                texts = {r.time_ms: r.text for r in read.readings}
                if any(shows(texts.get(t, ""), s.text) for t, s in zip(times, probes, strict=True)):
                    return band
                frames = [
                    await run_blocking(source_frame, video, t, root / f"f{t}.jpg") for t in times
                ]
                results = await self._locator.read(frames)
        rows = []
        for result, probe in zip(results, probes, strict=True):
            scale = subs.height / max(1, result.get("height") or subs.height)
            for line in result.get("lines") or ():
                if line["score"] >= SCAN_MIN_SCORE and shows(line["text"], probe.text):
                    rows.append((round(line["box"][1] * scale), round(line["box"][3] * scale)))
        if not rows:
            activity.logger.warning(
                "the heard words are not on screen at %s: the transcript stays as heard", times
            )
            return None
        found = band_of_rows(rows, subs.height)
        activity.logger.warning(
            "the detected subtitle band %s does not show the heard words; reading %s, "
            "where %d of %d were found",
            band,
            found,
            len(rows),
            len(probes),
        )
        return found

    async def _read(self, spec, transcript, band, plans) -> list[SubtitleReadings]:
        """The readings of each (span, times) plan, in order: each read once, from the
        frames' subtitle band, and kept beside the transcript so a retry reads nothing
        again."""
        video_key = source_video_key(spec)
        prefix = transcript.transcript_key.rsplit("/", 1)[0] + "/"
        keyed = []
        for span, times in plans:
            identity = json.dumps(
                [PROMPT_VERSION, self._reader.model_id, video_key, span, times, band]
            ).encode()
            key = prefix + "subtitle-speech/" + hashlib.sha256(identity).hexdigest() + ".json"
            keyed.append((span, times, key))
        with provider_errors(), tempfile.TemporaryDirectory(prefix="subtitle-speech-") as temp:
            root = Path(temp)
            video = root / "source.mp4"
            downloaded = asyncio.Lock()
            semaphore = asyncio.Semaphore(READ_CONCURRENCY)

            async def read(span, times, key) -> SubtitleReadings:
                try:
                    cached = await asyncio.to_thread(
                        self._store.get_bytes, key, produced_by="complete_transcript"
                    )
                except ArtifactMissingError:
                    pass
                else:
                    return SubtitleReadings.model_validate_json(cached)
                async with semaphore:
                    async with downloaded:
                        if not video.exists():
                            await run_blocking(download_source, self._store, video_key, video)
                    samples = [
                        (
                            t,
                            await run_blocking(
                                source_frame, video, t, root / f"{span[0]}-{t}.jpg", band
                            ),
                        )
                        for t in times
                    ]
                    result = await self._reader.read_subtitles(samples)
                    await asyncio.to_thread(
                        self._store.put_immutable_bytes, key, result.model_dump_json().encode()
                    )
                    return result

            async with background_heartbeat():
                results = await asyncio.gather(
                    *(read(*plan) for plan in keyed), return_exceptions=True
                )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        return results

    async def _commit(self, spec, transcript, doc, lines) -> Transcript:
        """`transcript` in the words of the subtitle `lines`, as a new document; `transcript`
        itself when they change nothing."""
        updated = with_screen_text(doc, lines)
        if updated == doc:
            return transcript
        heard = sum(s.source != "subtitle" for s in doc.segments)
        added = sum(s.source == "subtitle" for s in updated.segments) - (len(doc.segments) - heard)
        activity.logger.info(
            "%d subtitle line(s) read; %d shown with no speech added to the transcript",
            len(lines),
            added,
        )
        key = work_key_for(spec, 0, DOCUMENT_NAME)
        await asyncio.to_thread(put_json, self._store, key, updated)
        return Transcript(transcript_key=key, segment_count=len(updated.segments))
