"""Stand-ins for the subtitle track's activities and the project's build, registered under
the real names.

They keep the real shape: the read answers the reference of a document under the run's own
work folder with the line count the real reader found in video 7404760082623319347, the
translation answers the reference of a script beside it, both keep working (heartbeating, so a
cancel reaches them) for as long as a test says, and a cancel is noted. Publishing is the
fake of `ReviewFakes` with the requests recorded.
"""

import asyncio
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field

from temporalio import activity

from localization.activities.cover_geometry import CoverGeometry
from localization.contracts import (
    DubbedAudio,
    IngestResult,
    LocalizationInput,
    ProjectRef,
    PublishRequest,
    PublishResult,
    SourceSnapshot,
    SourceSubtitlesRef,
    SubProjectRef,
    SubtitleScriptRef,
    SubtitleTrack,
    SubTrack,
)
from localization.storage.object_store import ArtifactMissingError, work_key_for
from tests.support.review_fakes import ReviewFakes
from tests.support.subtitle_fakes import real_track

SYNTHESIZE = "synthesize_segments"


class ProjectReview(ReviewFakes):
    """`ReviewFakes` whose publish keeps the requests it was given. A failed run's row takes
    `failure_seconds` to write, as a database can: the run is still open while the
    activities it cancelled hear of it."""

    failure_seconds: float = 0.0

    def activities(self):
        base = super().activities()
        self.requests: list[PublishRequest] = []

        @activity.defn(name="publish")
        async def publish(spec: LocalizationInput, request: PublishRequest) -> PublishResult:
            self.requests.append(request)
            if request.outcome == "failed":
                await asyncio.sleep(self.failure_seconds)
            return PublishResult(outcome=request.outcome, project_key=request.project_key)

        return [
            a for a in base if getattr(a, "__temporal_activity_definition").name != "publish"
        ] + [publish]


@dataclass
class SubTrackFakes:
    # Seconds each step keeps working before it answers.
    read_seconds: float = 0.0
    translate_seconds: float = 0.0
    read_error: Exception | None = None
    translate_error: Exception | None = None
    # The first read finds the subtitle document gone, as one does after the band was lost.
    lose_first_read: bool = False
    calls: Counter = field(default_factory=Counter)
    reads: list[SubtitleTrack] = field(default_factory=list)
    translations: list[tuple[SourceSubtitlesRef, IngestResult, CoverGeometry | None]] = field(
        default_factory=list
    )
    # Names of the steps that were cancelled while working.
    cancelled: list[str] = field(default_factory=list)
    # (name, monotonic enter, monotonic exit).
    spans: list[tuple[str, float, float]] = field(default_factory=list)
    # Which build the project came from, with the sub track it was given (None for the old one).
    builds: list[tuple[str, SubTrack | None]] = field(default_factory=list)
    # What the new build reports as needing a person (the real one reads it off the project).
    sub_flags: tuple[str, ...] = ()

    async def _work(self, name: str, seconds: float) -> None:
        entered = time.monotonic()
        try:
            for _ in range(int(seconds * 10)):
                activity.heartbeat()
                await asyncio.sleep(0.1)
        except asyncio.CancelledError:
            self.cancelled.append(name)
            raise
        finally:
            self.spans.append((name, entered, time.monotonic()))

    def subtitle_activities(self) -> list[Callable]:
        fakes = self

        @activity.defn(name="read_source_subtitles")
        async def read_source_subtitles(
            spec: LocalizationInput, subtitles: SubtitleTrack
        ) -> SourceSubtitlesRef:
            fakes.calls["read_source_subtitles"] += 1
            fakes.reads.append(subtitles)
            await fakes._work("read_source_subtitles", fakes.read_seconds)
            if fakes.read_error is not None:
                raise fakes.read_error
            if fakes.lose_first_read and fakes.calls["read_source_subtitles"] == 1:
                raise ArtifactMissingError(subtitles.subtitle_key, "detect_subtitles")
            lines = len(await real_track())
            return SourceSubtitlesRef(
                key=work_key_for(spec, 0, "source-subtitles.json"), line_count=lines
            )

        @activity.defn(name="translate_subtitles")
        async def translate_subtitles(
            spec: LocalizationInput,
            source: SourceSubtitlesRef,
            ingest: IngestResult,
            geometry: CoverGeometry | None,
        ) -> SubtitleScriptRef:
            fakes.calls["translate_subtitles"] += 1
            fakes.translations.append((source, ingest, geometry))
            await fakes._work("translate_subtitles", fakes.translate_seconds)
            if fakes.translate_error is not None:
                raise fakes.translate_error
            return SubtitleScriptRef(
                key=work_key_for(spec, 0, "subtitle-script.v1.json"), version=1
            )

        return [read_source_subtitles, translate_subtitles]

    def project_activities(self) -> list[Callable]:
        fakes = self

        @activity.defn(name="capture_review_source")
        async def capture(spec: LocalizationInput) -> SourceSnapshot:
            return SourceSnapshot(
                source_key=spec.video_key,
                etag='"etag"',
                snapshot_key=f"work/{spec.aweme_id}/g{spec.generation}/r0/source.mp4",
                sha256="a" * 64,
            )

        @activity.defn(name="build_review_project")
        async def build(
            spec: LocalizationInput,
            dub: DubbedAudio,
            ingest: IngestResult,
            subtitles: SubtitleTrack,
            engine: str | None,
        ) -> ProjectRef:
            fakes.builds.append(("build_review_project", None))
            return ProjectRef(project_key=f"review/{spec.aweme_id}/g{spec.generation}/head.json")

        @activity.defn(name="build_review_project_v2")
        async def build_v2(
            spec: LocalizationInput,
            dub: DubbedAudio,
            ingest: IngestResult,
            subtitles: SubtitleTrack,
            engine: str | None,
            sub_track: SubTrack,
        ) -> SubProjectRef:
            fakes.builds.append(("build_review_project_v2", sub_track))
            return SubProjectRef(
                project_key=f"review/{spec.aweme_id}/g{spec.generation}/head.json",
                sub_flags=fakes.sub_flags,
            )

        return [capture, build, build_v2]
