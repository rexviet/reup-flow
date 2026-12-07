"""Give the translator source pixels as independently read, timestamped text."""

import asyncio
import hashlib
import json
import math
import re
import tempfile
from functools import partial
from pathlib import Path

from temporalio import activity
from temporalio.exceptions import ApplicationError

from localization.activities.band_readings import (
    band_duration,
    band_plans,
    nearest_frame,
    readings_key,
)
from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import probe_video, run_blocking, run_ffmpeg
from localization.activities.localizer_ports import read_subtitle_document, read_transcript_document
from localization.activities.synthesize import background_heartbeat
from localization.agents.localizer import LocalizerDeps
from localization.contracts import SubtitleDocument
from localization.contracts.limits import ensure_payload_fits
from localization.contracts.source_evidence import (
    SourceEvidence,
    SourceEvidenceDocument,
    SubtitleReading,
    SubtitleReadings,
)
from localization.providers.errors import PermanentProviderError
from localization.storage.object_store import ArtifactMissingError

PROMPT_VERSION = "source-subtitles-3"


# Burned-in subtitles do not follow the speech exactly: on real sources they appear
# 0.2-0.3 s after the words start and stay up ~0.6 s after they end, so a short line's
# middle frame often shows no subtitle at all. The window starts a little before the
# speech, runs on past its end, and is sampled densely enough that a subtitle shown for
# half a second is still caught.
SUBTITLE_LEAD_MS = 200
SUBTITLE_LINGER_MS = 600
SAMPLE_STEP_MS = 300
MAX_SAMPLES = 8


def sample_times(
    start_ms: int, end_ms: int, video_duration_ms: int | None = None
) -> tuple[int, ...]:
    """Frame times to read for a speech span: every ~0.3 s from just before the speech
    to well after it (at most eight), kept inside the video when its length is known."""
    first = max(0, start_ms - SUBTITLE_LEAD_MS)
    last = max(end_ms, start_ms + 1) - 1 + SUBTITLE_LINGER_MS
    if video_duration_ms:
        last = min(last, video_duration_ms - 1)
    last = max(first, last)
    span = last - first
    count = min(MAX_SAMPLES, max(1, math.ceil(span / SAMPLE_STEP_MS) + 1))
    if count == 1:
        return (first + span // 2,)
    return tuple(dict.fromkeys(first + round(span * index / (count - 1)) for index in range(count)))


def subtitle_band(subtitles: SubtitleDocument) -> tuple[int, int] | None:
    """(top, height) of the frame strip read for subtitles: the detected region with half
    its height (at least 16 px) above and below; None when no region was found."""
    region = subtitles.region
    if region is None:
        return None
    padding = max(16, region.h // 2)
    top = max(0, region.y - padding)
    bottom = min(subtitles.height, region.y + region.h + padding)
    return (top, bottom - top)


def source_frame(video: Path, time_ms: int, output: Path, band=None) -> bytes:
    filters = "scale=768:-2"
    if band is not None:
        top, height = band
        filters = f"crop=iw:{height}:0:{top},scale=1024:-2"
    try:
        run_ffmpeg(
            [
                "-ss",
                f"{time_ms / 1000:.3f}",
                "-i",
                str(video),
                "-frames:v",
                "1",
                "-an",
                "-vf",
                filters,
                "-q:v",
                "3",
                str(output),
            ],
            timeout=60,
        )
        if not output.exists():
            # Audio/container duration can extend past the last video frame. ffmpeg
            # then succeeds without writing an image. Decode the short tail and keep
            # its final frame, rather than substituting an earlier subtitle blindly.
            duration_ms = probe_video(video).duration_ms
            if 0 <= duration_ms - time_ms <= 250:
                run_ffmpeg(
                    [
                        "-ss",
                        f"{max(0, time_ms - 250) / 1000:.3f}",
                        "-i",
                        str(video),
                        "-an",
                        "-vf",
                        filters,
                        "-q:v",
                        "3",
                        "-update",
                        "1",
                        str(output),
                    ],
                    timeout=60,
                )
        if not output.exists():
            raise PermanentProviderError(f"source frame: no video frame at {time_ms} ms")
        return output.read_bytes()
    finally:
        output.unlink(missing_ok=True)


def evidence_from_band(segment, times, band_texts: dict[int, str]) -> SourceEvidence | None:
    """A segment's evidence from the whole band's kept readings: at each of its `times`, the
    reading of the nearest band frame (at most a quarter second away). None when a time has
    no kept frame there (the band was read elsewhere, or not at all): it is read afresh."""
    seen, readings = set(), []
    for time_ms in times:
        frame = nearest_frame(time_ms)
        if frame not in band_texts:
            return None
        text = band_texts[frame]
        if text.strip() and text not in seen:
            seen.add(text)
            readings.append(SubtitleReading(time_ms=frame, text=text))
    return SourceEvidence(segment_id=segment.id, readings=tuple(readings))


class SourceEvidenceActivity:
    def __init__(self, store, reader):
        self.store = store
        self.reader = reader

    async def _band_texts(self, deps, prefix, band, subtitles, transcript) -> dict[int, str]:
        """The text `complete_transcript` read at each frame of the subtitle band, by frame
        time, from the batches it kept for this video, reader and band; empty when it read
        none (no band, another band, or a run from before the band was read whole). A frame
        a kept batch carries no reading for showed no text."""
        if band is None:
            return {}
        plans = band_plans(band_duration(subtitles, transcript), self.reader)
        model_id = self.reader.model_id

        async def load(span, times) -> dict[int, str]:
            key = readings_key(prefix, model_id, deps.source_video_key, span, times, band)
            try:
                data = await asyncio.to_thread(
                    self.store.get_bytes, key, produced_by="complete_transcript"
                )
            except ArtifactMissingError:
                return {}
            texts = dict.fromkeys(times, "")
            for reading in SubtitleReadings.model_validate_json(data).readings:
                if reading.time_ms in texts:
                    texts[reading.time_ms] = reading.text
            return texts

        texts: dict[int, str] = {}
        for span, times in plans:
            texts.update(await load(span, times))
        return texts

    @activity.defn(name="localizer_source_evidence")
    async def collect(self, deps: LocalizerDeps) -> SourceEvidenceDocument:
        prefix = deps.transcript_key.rsplit("/", 1)[0] + "/"
        if (
            not deps.contextual
            or re.fullmatch(rf"work/{deps.aweme_id}/g[0-9]+/r0/", prefix) is None
            or deps.source_video_key != prefix + "source.mp4"
        ):
            raise ApplicationError(
                "source evidence requires the captured generation source",
                type="InvalidSourceEvidence",
                non_retryable=True,
            )
        with provider_errors(), tempfile.TemporaryDirectory(prefix="source-evidence-") as temp:
            root = Path(temp)
            video = root / "source.mp4"
            transcript = await asyncio.to_thread(
                read_transcript_document, self.store, deps.transcript_key
            )
            subtitles = await asyncio.to_thread(
                read_subtitle_document, self.store, deps.subtitle_key
            )
            band = subtitle_band(subtitles)
            band_texts = await self._band_texts(deps, prefix, band, subtitles, transcript)
            video_duration_ms = getattr(subtitles, "duration_ms", None)
            semaphore = asyncio.Semaphore(4)
            per_read = getattr(self.reader, "frames_per_read", MAX_SAMPLES)

            def cache_key(segment, times) -> str:
                identity = json.dumps(
                    [
                        PROMPT_VERSION,
                        self.reader.model_id,
                        deps.source_video_key,
                        segment.id,
                        times,
                        band,
                    ]
                ).encode()
                return prefix + "source-evidence/" + hashlib.sha256(identity).hexdigest() + ".json"

            async def cached(key) -> SourceEvidence | None:
                try:
                    data = await asyncio.to_thread(
                        self.store.get_bytes, key, produced_by="localizer_source_evidence"
                    )
                except ArtifactMissingError:
                    return None
                return SourceEvidence.model_validate_json(data)

            async def frames(segment, times) -> list[tuple[int, bytes]]:
                samples = []
                for time_ms in times:
                    try:
                        frame = await run_blocking(
                            source_frame,
                            video,
                            time_ms,
                            root / f"{segment.id}-{time_ms}.jpg",
                            band,
                        )
                    except PermanentProviderError:
                        # Past the speech the frames only catch a late subtitle; when
                        # the video ends first there is nothing there to read.
                        if time_ms < segment.end_ms or not samples:
                            raise
                        break
                    samples.append((time_ms, frame))
                return samples

            async def read_pack(pack) -> dict[int, SourceEvidence]:
                """Reads several segments' frames in one request (a frame two segments
                share is sent once), then files each segment's readings under it."""
                async with semaphore:
                    per_segment = [
                        (segment, key, await frames(segment, times)) for segment, times, key in pack
                    ]
                    unique: dict[int, bytes] = {}
                    for _, _, samples in per_segment:
                        for time_ms, frame in samples:
                            unique.setdefault(time_ms, frame)
                    result = await self.reader.read_subtitles(sorted(unique.items()))
                    by_time = {reading.time_ms: reading for reading in result.readings}
                    out = {}
                    for segment, key, samples in per_segment:
                        # Repeated frames supply no new words. Preserve the first timestamp
                        # of every distinct reading; all evidence remains source data.
                        seen, readings = set(), []
                        for time_ms, _ in samples:
                            reading = by_time.get(time_ms)
                            if reading and reading.text.strip() and reading.text not in seen:
                                seen.add(reading.text)
                                readings.append(reading)
                        evidence = SourceEvidence(segment_id=segment.id, readings=tuple(readings))
                        await asyncio.to_thread(
                            self.store.put_immutable_bytes,
                            key,
                            evidence.model_dump_json().encode(),
                        )
                        out[segment.id] = evidence
                    return out

            segments = [s for s in transcript.segments if s.id in deps.expected_ids()]
            found: dict[int, SourceEvidence] = {}
            packs, pack, size = [], [], 0
            from_band = 0
            for segment in segments:
                times = sample_times(segment.start_ms, segment.end_ms, video_duration_ms)
                key = cache_key(segment, times)
                hit = await cached(key)
                if hit is not None:
                    found[segment.id] = hit
                    continue
                kept = evidence_from_band(segment, times, band_texts)
                if kept is not None:
                    found[segment.id] = kept
                    from_band += 1
                    continue
                if pack and size + len(times) > per_read:
                    packs.append(pack)
                    pack, size = [], 0
                pack.append((segment, times, key))
                size += len(times)
            if pack:
                packs.append(pack)
            if band_texts:
                activity.logger.info(
                    "%d of %d segment(s) taken from the band read for the transcript",
                    from_band,
                    len(segments),
                )
            if packs:
                await run_blocking(
                    partial(self.store.download_file, produced_by="capture_review_source"),
                    deps.source_video_key,
                    video,
                )

            async with background_heartbeat():
                results = await asyncio.gather(
                    *(read_pack(p) for p in packs), return_exceptions=True
                )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
                found.update(result)
            evidence = [found[segment.id] for segment in segments]
            document = SourceEvidenceDocument(evidence=tuple(evidence))
            ensure_payload_fits(document, "timestamped source evidence")
            return document
