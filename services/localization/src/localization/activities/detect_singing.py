"""Which transcript segments are sung. A sung segment keeps the original sound: it is
captioned but not dubbed, and the mix carries the original vocals over it.

Each segment's own stretch of the source video's original audio (music included) is played
to an audio-capable model, twice with two different questions, and the segment is sung only
when both answers say so. The separated vocals were tried first and made a spoken line
read as sung; the original sound did not. When the source video is not stored beside the
transcript the vocals are used instead. A segment shorter than `MIN_SINGING_MS` is never
asked: too short to tell, and the measured mistakes were all such lines. It is sung only
when it sits right against a song (`SONG_MIN_LINES` sung segments in a row, within
`SUNG_NEIGHBOUR_MS`): the last short line of a song, which dubbed would put a voice over the
singing. A sung segment that is not part of a song stays speech: a lone line the model calls
sung is most often spoken over music or vocalised, and kept original it would go undubbed.
A song can play under a character talking; the transcript then holds the talking, so the
sung lines are read once more as text and the ones that are a character talking (a name
called, a question, an order) are dubbed, short lines included. Rap counts as lyrics.
Some collections sing their songs whole, a character rarely talking over them: there the
lines between two sung lines (`SONG_BLOCK_MAX_LINES` at most, no pause over
`SONG_BLOCK_GAP_MS`) are sung whatever their length or the audio model's answer, unless
their words are a character talking.
With no model configured nothing is asked, every segment stays speech, and the result says
the check was not made.
"""

import asyncio
import hashlib
import json
import tempfile
from functools import partial
from pathlib import Path

from temporalio import activity

from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import run_blocking, run_ffmpeg
from localization.activities.localizer_ports import read_transcript_document
from localization.activities.persist import put_json
from localization.activities.synthesize import background_heartbeat
from localization.contracts import LocalizationInput, SingingCheck, Transcript
from localization.observability.tracing import tag_session
from localization.providers.singing import SingingDetector
from localization.storage.object_store import (
    ArtifactMissingError,
    ObjectStore,
    require_work_key,
    work_key_for,
)

PROMPT_VERSION = "singing-3"
# Lines under about two seconds were the only ones the model got wrong (0.9 s and 1.4 s).
MIN_SINGING_MS = 2000
# A short segment this close to a sung one belongs to the same song.
SUNG_NEIGHBOUR_MS = 1000
# Sung segments in a row that make a song; fewer may be speech over music.
SONG_MIN_LINES = 3
# Where songs are sung whole: at most this many lines between two sung lines, none further
# than this from the next, are part of the song.
SONG_BLOCK_MAX_LINES = 3
SONG_BLOCK_GAP_MS = 1500
# Clips asked about at once.
ASK_CONCURRENCY = 4
DOCUMENT_NAME = "transcript.singing.json"


def song_lines(ordered, singing: set[int]) -> set[int]:
    """The sung segments that are part of a song: a run of at least `SONG_MIN_LINES` sung
    segments in a row. A lone sung segment is often a line spoken over music."""
    found: set[int] = set()
    run: list[int] = []
    for s in [*ordered, None]:
        if s is not None and s.id in singing:
            run.append(s.id)
            continue
        if len(run) >= SONG_MIN_LINES:
            found.update(run)
        run = []
    return found


def songs(segments, singing: set[int], *, whole_songs: bool = False) -> set[int]:
    """The segments that are sung in the end: the model's sung segments that make a song,
    with the short lines that sit right against one. Where songs are sung whole, a line
    between two sung lines counts as sung before the songs are found."""
    ordered = sorted(segments, key=lambda s: s.start_ms)
    if whole_songs:
        singing = singing | between_sung_lines(ordered, singing)
    return song_lines(ordered, singing | short_lines_of_songs(segments, singing))


def between_sung_lines(ordered, singing: set[int]) -> set[int]:
    """Runs of up to `SONG_BLOCK_MAX_LINES` segments with a sung line right before and right
    after them, no pause longer than `SONG_BLOCK_GAP_MS` in between: one song the model
    heard parts of as speech, which the splitting of its lyrics into lines makes common."""
    found: set[int] = set()
    i = 0
    while i < len(ordered):
        if ordered[i].id in singing:
            i += 1
            continue
        j = i
        while j < len(ordered) and ordered[j].id not in singing:
            j += 1
        if (
            0 < i
            and j < len(ordered)
            and j - i <= SONG_BLOCK_MAX_LINES
            and all(
                b.start_ms - a.end_ms <= SONG_BLOCK_GAP_MS
                for a, b in zip(ordered[i - 1 : j], ordered[i : j + 1], strict=True)
            )
        ):
            found.update(s.id for s in ordered[i:j])
        i = j
    return found


def short_lines_of_songs(segments, singing: set[int]) -> set[int]:
    """The segments too short to be asked that sit right against a song (see `song_lines`),
    repeatedly, so a run of short lines inside a song is sung too."""
    ordered = sorted(segments, key=lambda s: s.start_ms)
    found: set[int] = set()
    while True:
        songs = song_lines(ordered, singing | found)
        more = {
            s.id
            for i, s in enumerate(ordered)
            if s.id not in singing | found
            and s.end_ms - s.start_ms < MIN_SINGING_MS
            and any(
                n.id in songs
                and (
                    0 <= s.start_ms - n.end_ms <= SUNG_NEIGHBOUR_MS
                    or 0 <= n.start_ms - s.end_ms <= SUNG_NEIGHBOUR_MS
                )
                for n in ordered[max(0, i - 1) : i + 2]
            )
        }
        if not more:
            return found
        found |= more


def audio_clip(audio: Path, start_ms: int, end_ms: int, out: Path) -> bytes:
    """The audio of a file (video or wav) from `start_ms` to `end_ms`, as 16 kHz mono wav."""
    run_ffmpeg(
        [
            "-ss",
            f"{start_ms / 1000:.3f}",
            "-t",
            f"{(end_ms - start_ms) / 1000:.3f}",
            "-i",
            str(audio),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            str(out),
        ],
        timeout=60,
    )
    try:
        return out.read_bytes()
    finally:
        out.unlink(missing_ok=True)


class DetectSingingActivity:
    def __init__(
        self,
        store: ObjectStore,
        detector: SingingDetector | None,
        whole_song_collections: frozenset[str] = frozenset(),
    ) -> None:
        self._store = store
        self._detector = detector
        self._whole_song_collections = whole_song_collections

    async def _spoken(self, detector, segments, singing: set[int], prefix: str) -> set[int]:
        """The sung segments whose words are a character talking over the song, asked once
        per set of lines and kept beside the transcript."""
        ordered = sorted(segments, key=lambda s: s.start_ms)
        lines = [(s.id, s.text, s.id in singing) for s in ordered]
        identity = json.dumps([PROMPT_VERSION, detector.lyrics_model_id, lines]).encode()
        key = prefix + "singing/lyrics-" + hashlib.sha256(identity).hexdigest() + ".json"
        try:
            cached = await asyncio.to_thread(
                self._store.get_bytes, key, produced_by="detect_singing"
            )
        except ArtifactMissingError:
            spoken = await detector.spoken_lines(lines)
            await asyncio.to_thread(
                self._store.put_immutable_bytes, key, json.dumps(sorted(spoken)).encode()
            )
            return spoken
        return set(json.loads(cached))

    @activity.defn(name="detect_singing")
    async def detect_singing(
        self, spec: LocalizationInput, transcript: Transcript, vocals_key: str
    ) -> SingingCheck:
        tag_session(spec.aweme_id)
        detector = self._detector
        if detector is None:
            activity.logger.warning(
                "singing not checked: SINGING_MODEL is not set, every segment stays speech"
            )
            return SingingCheck(transcript=transcript, checked=False)
        require_work_key(spec, transcript.transcript_key)
        require_work_key(spec, vocals_key)
        doc = await asyncio.to_thread(
            read_transcript_document, self._store, transcript.transcript_key
        )
        asked = [s for s in doc.segments if s.end_ms - s.start_ms >= MIN_SINGING_MS]
        prefix = transcript.transcript_key.rsplit("/", 1)[0] + "/"
        singing: set[int] = set()
        if asked:
            with provider_errors(), tempfile.TemporaryDirectory(prefix="singing-") as temp:
                root = Path(temp)
                audio, audio_key = root / "source.mp4", prefix + "source.mp4"
                try:
                    await run_blocking(
                        partial(self._store.download_file, produced_by="capture_review_source"),
                        audio_key,
                        audio,
                    )
                except ArtifactMissingError:
                    # No stored source video: fall back to the separated vocals, which
                    # `ingest` produced (if they are gone it runs again).
                    audio, audio_key = root / "vocals.wav", vocals_key
                    await run_blocking(
                        partial(self._store.download_file, produced_by="ingest"),
                        audio_key,
                        audio,
                    )
                semaphore = asyncio.Semaphore(ASK_CONCURRENCY)

                async def ask(segment) -> bool:
                    identity = json.dumps(
                        [
                            PROMPT_VERSION,
                            detector.model_id,
                            audio_key,
                            segment.start_ms,
                            segment.end_ms,
                        ]
                    ).encode()
                    key = prefix + "singing/" + hashlib.sha256(identity).hexdigest() + ".json"
                    try:
                        cached = await asyncio.to_thread(
                            self._store.get_bytes, key, produced_by="detect_singing"
                        )
                    except ArtifactMissingError:
                        pass
                    else:
                        return bool(json.loads(cached)["singing"])
                    async with semaphore:
                        wav = await run_blocking(
                            audio_clip,
                            audio,
                            segment.start_ms,
                            segment.end_ms,
                            root / f"{segment.id}.wav",
                        )
                        answer = await detector.is_singing(wav)
                    await asyncio.to_thread(
                        self._store.put_immutable_bytes,
                        key,
                        json.dumps({"singing": answer}).encode(),
                    )
                    return answer

                async with background_heartbeat():
                    answers = await asyncio.gather(*(ask(s) for s in asked), return_exceptions=True)
                for answer in answers:
                    if isinstance(answer, BaseException):
                        raise answer
                singing = {s.id for s, sung in zip(asked, answers, strict=True) if sung}
                whole = (
                    spec.collection is not None
                    and spec.collection.name in self._whole_song_collections
                )
                singing = songs(doc.segments, singing, whole_songs=whole)
                if singing:
                    spoken = await self._spoken(detector, doc.segments, singing, prefix)
                    # A line whose words are talk is dubbed even when it is short and
                    # sits against the song.
                    singing = songs(doc.segments, singing - spoken, whole_songs=whole) - spoken
        kinds = ["singing" if s.id in singing else "speech" for s in doc.segments]
        ids = tuple(sorted(singing))
        if all(s.kind == kind for s, kind in zip(doc.segments, kinds, strict=True)):
            return SingingCheck(transcript=transcript, checked=True, singing_ids=ids)
        activity.logger.info("segments %s are sung: their original sound is kept", list(ids))
        marked = doc.model_copy(
            update={
                "segments": tuple(
                    s.model_copy(update={"kind": kind})
                    for s, kind in zip(doc.segments, kinds, strict=True)
                )
            }
        )
        key = work_key_for(spec, 0, DOCUMENT_NAME)
        await asyncio.to_thread(put_json, self._store, key, marked)
        return SingingCheck(
            transcript=Transcript(transcript_key=key, segment_count=len(marked.segments)),
            checked=True,
            singing_ids=ids,
        )
