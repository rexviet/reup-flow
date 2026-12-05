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

from localization.activities.errors import provider_errors
from localization.activities.ffmpeg import probe_video, run_blocking, run_ffmpeg
from localization.activities.localizer_ports import read_subtitle_document, read_transcript_document
from localization.activities.synthesize import background_heartbeat
from localization.agents.localizer import LocalizerDeps
from localization.contracts import SubtitleDocument
from localization.contracts.limits import ensure_payload_fits
from localization.contracts.source_evidence import SourceEvidence, SourceEvidenceDocument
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


class SourceEvidenceActivity:
    def __init__(self, store, reader):
        self.store = store
        self.reader = reader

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
            await run_blocking(
                partial(self.store.download_file, produced_by="capture_review_source"),
                deps.source_video_key,
                video,
            )
            transcript = await asyncio.to_thread(
                read_transcript_document, self.store, deps.transcript_key
            )
            subtitles = await asyncio.to_thread(
                read_subtitle_document, self.store, deps.subtitle_key
            )
            band = subtitle_band(subtitles)
            video_duration_ms = getattr(subtitles, "duration_ms", None)
            semaphore = asyncio.Semaphore(4)

            async def read(segment):
                times = sample_times(segment.start_ms, segment.end_ms, video_duration_ms)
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
                key = prefix + "source-evidence/" + hashlib.sha256(identity).hexdigest() + ".json"
                try:
                    cached = await asyncio.to_thread(
                        self.store.get_bytes, key, produced_by="localizer_source_evidence"
                    )
                except ArtifactMissingError:
                    pass
                else:
                    return SourceEvidence.model_validate_json(cached)
                async with semaphore:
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
                    result = await self.reader.read_subtitles(samples)
                    # Repeated frames supply no new words. Preserve the first timestamp
                    # of every distinct reading; all evidence remains source data.
                    seen, readings = set(), []
                    for reading in result.readings:
                        if reading.text.strip() and reading.text not in seen:
                            seen.add(reading.text)
                            readings.append(reading)
                    evidence = SourceEvidence(segment_id=segment.id, readings=tuple(readings))
                    await asyncio.to_thread(
                        self.store.put_immutable_bytes, key, evidence.model_dump_json().encode()
                    )
                    return evidence

            async with background_heartbeat():
                evidence = await asyncio.gather(
                    *(
                        read(segment)
                        for segment in transcript.segments
                        if segment.id in deps.expected_ids()
                    ),
                    return_exceptions=True,
                )
            for result in evidence:
                if isinstance(result, BaseException):
                    raise result
            document = SourceEvidenceDocument(evidence=tuple(evidence))
            ensure_payload_fits(document, "timestamped source evidence")
            return document
