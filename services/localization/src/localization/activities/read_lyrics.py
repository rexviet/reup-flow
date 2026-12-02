"""Song lyrics shown on screen become the sung segments of their song.

The speech-to-text hears a song badly: it runs two or three sung lines into one segment,
mishears words, and drops lines it cannot make out, so the captions over a song were
merged, wrong or missing. Many videos show the song's lyrics on screen as it is sung,
often apart from the dialogue subtitle (one or two short stacked lines at a side of the
frame). Around every song the singing check found, the lower part of the frame is read two
frames a second, past the song's sung segments for as long as lyrics keep showing; every
distinct lyric becomes a sung segment from the frame it is first read on to the frame
after its last, read from the screen like a subtitle. A heard segment under the lyrics
that is sung, or whose words are the lyrics', gives way to them; one that is not (a
character talking over the song) stays, and the lyrics shown while it is spoken are left
out so the two never share the screen. A video with no song, or a song with no lyrics on
screen, keeps its transcript as it is.
"""

import asyncio
import hashlib
import json
import tempfile
from collections.abc import Sequence
from pathlib import Path

from temporalio import activity

from localization.activities.complete_transcript import _alike, lines_from_readings
from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import probe_video, run_blocking
from localization.activities.ingest import download_source
from localization.activities.localizer_ports import read_transcript_document
from localization.activities.persist import put_json
from localization.activities.source_evidence import source_frame
from localization.activities.synthesize import background_heartbeat
from localization.contracts import (
    LocalizationInput,
    SttSegment,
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

PROMPT_VERSION = "song-lyrics-2"
DOCUMENT_NAME = "transcript.lyrics.json"
# A frame every STEP_MS, at the middle of its slot; READ_BATCH frames to a request, so a
# request reads one CHUNK_MS stretch of the video and is cached by it.
STEP_MS = 500
READ_BATCH = 8
CHUNK_MS = STEP_MS * READ_BATCH
# Sung segments this close together are one song.
SONG_GAP_MS = 8000
# Read this far before a song's first sung segment and after its last at once; past that,
# read on while lyrics keep showing, up to REACH_MS from the song's sung segments.
LEAD_MS = 4000
REACH_MS = 60_000
# The lower part of the frame, where lyrics and subtitles are shown: from this share of
# the height down.
BAND_TOP = 0.6
# A heard segment this alike to the lyrics shown over it is those lyrics, heard.
SAME_LYRICS_RATIO = 0.5
# What is left of a lyric beside a character's line shorter than this is not shown.
MIN_LYRIC_MS = 700
READ_CONCURRENCY = 4


def songs(segments: Sequence[SttSegment], gap_ms: int = SONG_GAP_MS) -> list[tuple[int, int]]:
    """(start, end) of each run of sung segments, the runs no more than `gap_ms` apart
    joined; in time order."""
    found: list[list[int]] = []
    for segment in sorted(segments, key=lambda s: s.start_ms):
        if segment.kind != "singing":
            continue
        if found and segment.start_ms - found[-1][1] <= gap_ms:
            found[-1][1] = max(found[-1][1], segment.end_ms)
        else:
            found.append([segment.start_ms, segment.end_ms])
    return [(a, b) for a, b in found]


def chunk_times(chunk: int, duration_ms: int) -> list[int]:
    """The frames read for a chunk: the middle of each STEP_MS slot, inside the video."""
    start = chunk * CHUNK_MS
    return [t for t in range(start + STEP_MS // 2, start + CHUNK_MS, STEP_MS) if t < duration_ms]


def _shows(readings: SubtitleReadings) -> bool:
    return any(r.text.strip() for r in readings.readings)


def _without(line: tuple[int, int, str], spoken: Sequence[tuple[int, int]]):
    """The parts of a lyric line shown while nobody in `spoken` talks, each at least
    MIN_LYRIC_MS long."""
    pieces = [(line[0], line[1])]
    for start, end in spoken:
        pieces = [
            part
            for a, b in pieces
            for part in ((a, min(b, start)), (max(a, end), b))
            if part[1] > part[0]
        ]
    return [(a, b, line[2]) for a, b in pieces if b - a >= MIN_LYRIC_MS]


def with_lyrics(
    segments: Sequence[SttSegment], lines: Sequence[tuple[int, int, str]], language: str | None
) -> list[SttSegment]:
    """The segments with `lines` in place of the heard segments they show: a segment under
    a lyric gives way when it is sung or its words are the lyric's, and stays when it is a
    character talking, the lyric then shown only around it. In time order, numbered by
    position."""
    kept: list[SttSegment] = []
    for segment in segments:
        shown = [text for a, b, text in lines if a < segment.end_ms and b > segment.start_ms]
        lyric = shown and (
            segment.kind == "singing"
            or max(_alike(segment.text, t) for t in [*shown, "".join(shown)]) >= SAME_LYRICS_RATIO
        )
        if not lyric:
            kept.append(segment)
    talk = [(s.start_ms, s.end_ms) for s in kept]
    sung = [
        SttSegment(
            id=0,
            start_ms=a,
            end_ms=b,
            text=text,
            language=language,
            source="subtitle",
            kind="singing",
        )
        for line in lines
        for a, b, text in _without(line, talk)
    ]
    ordered = sorted([*kept, *sung], key=lambda s: (s.start_ms, s.end_ms))
    return [s.model_copy(update={"id": i}) for i, s in enumerate(ordered)]


def readings_in_order(read: dict[int, SubtitleReadings], duration_ms: int):
    """Every chunk's readings in time order, a blank one after each chunk the next is not
    read for: a lyric is known to show only as far as it was read."""
    readings: list[SubtitleReading] = []
    for chunk in sorted(read):
        readings.extend(read[chunk].readings)
        after = (chunk + 1) * CHUNK_MS + STEP_MS // 2
        if chunk + 1 not in read and after < duration_ms:
            readings.append(SubtitleReading(time_ms=after, text=""))
    return readings


class ReadLyricsActivity:
    def __init__(self, store: ObjectStore, reader) -> None:
        """`reader` reads lyrics from frames (`VisionOcr.read_lyrics`)."""
        self._store = store
        self._reader = reader

    @activity.defn(name="read_lyrics")
    async def read_lyrics(self, spec: LocalizationInput, transcript: Transcript) -> Transcript:
        """The transcript with each song's on-screen lyrics as its sung segments;
        `transcript` itself when no song shows any."""
        tag_session(spec.aweme_id)
        require_work_key(spec, transcript.transcript_key)
        doc = await asyncio.to_thread(
            read_transcript_document, self._store, transcript.transcript_key
        )
        found = songs(doc.segments)
        if not found:
            return transcript
        prefix = transcript.transcript_key.rsplit("/", 1)[0] + "/"
        with provider_errors(), tempfile.TemporaryDirectory(prefix="song-lyrics-") as temp:
            root = Path(temp)
            video = root / "source.mp4"
            await run_blocking(download_source, self._store, source_video_key(spec), video)
            info = await run_blocking(probe_video, video)
            duration = doc.duration_ms or info.duration_ms
            top = int(info.height * BAND_TOP)
            band = (top, info.height - top)
            reader = _ChunkReader(self, spec, prefix, video, root, band, duration)
            async with background_heartbeat():
                read = await reader.songs(found)
        lines = lines_from_readings(readings_in_order(read, duration), duration)
        if not lines:
            return transcript
        segments = with_lyrics(doc.segments, lines, doc.language)
        activity.logger.info("%d lyric line(s) read from the screen", len(lines))
        updated = TranscriptDocument(
            language=doc.language, duration_ms=doc.duration_ms, segments=segments, words=doc.words
        )
        key = work_key_for(spec, 0, DOCUMENT_NAME)
        await asyncio.to_thread(put_json, self._store, key, updated)
        return Transcript(transcript_key=key, segment_count=len(segments))


class _ChunkReader:
    """Reads the lyric band chunk by chunk, each chunk once and cached beside the
    transcript, so a retry reads nothing again."""

    def __init__(self, owner, spec, prefix, video, root, band, duration_ms):
        self._owner, self._spec, self._prefix = owner, spec, prefix
        self._video, self._root, self._band = video, root, band
        self._duration = duration_ms
        self._semaphore = asyncio.Semaphore(READ_CONCURRENCY)
        self.read: dict[int, SubtitleReadings] = {}

    async def songs(self, found: Sequence[tuple[int, int]]) -> dict[int, SubtitleReadings]:
        last = max(0, (self._duration - 1) // CHUNK_MS)
        for start, end in found:
            first_chunk = max(0, (start - LEAD_MS) // CHUNK_MS)
            last_chunk = min(last, (end + LEAD_MS) // CHUNK_MS)
            await self._many(range(first_chunk, last_chunk + 1))
            # Lyrics may show before the first sung segment and after the last one the
            # singing check found: read on while they do.
            low = max(0, (start - REACH_MS) // CHUNK_MS)
            chunk = first_chunk
            while chunk > low and _shows(self.read[chunk]):
                chunk -= 1
                await self._many([chunk])
            high = min(last, (end + REACH_MS) // CHUNK_MS)
            chunk = last_chunk
            while chunk < high and _shows(self.read[chunk]):
                chunk += 1
                await self._many([chunk])
        return self.read

    async def _many(self, chunks) -> None:
        wanted = [c for c in chunks if c not in self.read]
        results = await asyncio.gather(*(self._chunk(c) for c in wanted))
        self.read.update(zip(wanted, results, strict=True))

    async def _chunk(self, chunk: int) -> SubtitleReadings:
        times = chunk_times(chunk, self._duration)
        if not times:
            return SubtitleReadings(readings=())
        reader = self._owner._reader
        store = self._owner._store
        identity = json.dumps(
            [PROMPT_VERSION, reader.model_id, source_video_key(self._spec), times, self._band]
        ).encode()
        key = self._prefix + "song-lyrics/" + hashlib.sha256(identity).hexdigest() + ".json"
        try:
            cached = await asyncio.to_thread(store.get_bytes, key, produced_by="read_lyrics")
        except ArtifactMissingError:
            pass
        else:
            return SubtitleReadings.model_validate_json(cached)
        async with self._semaphore:
            samples = [
                (
                    t,
                    await run_blocking(
                        source_frame, self._video, t, self._root / f"{t}.jpg", self._band
                    ),
                )
                for t in times
            ]
            result = await reader.read_lyrics(samples)
        await asyncio.to_thread(store.put_immutable_bytes, key, result.model_dump_json().encode())
        return result
