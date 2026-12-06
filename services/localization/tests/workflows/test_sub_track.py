"""The subtitle track inside the real workflow: the video's burned-in subtitle is read and
translated beside the voice, the voice path is as it was, and a run that does not ask for the
track (or whose video is skipped, or whose band was never found) records no step of it.

The workflow, the Localizer and the Dubber are the real ones on scripted models; the
subtitle steps and the project build are stand-ins with the real shape."""

import asyncio
import json
import uuid
from collections import Counter
from datetime import datetime

import pytest
from temporalio import activity
from temporalio.api.enums.v1 import EventType
from temporalio.client import Client, WorkflowFailureError, WorkflowHandle
from temporalio.exceptions import ApplicationError

from localization.contracts import (
    LocalizationInput,
    LocalizationResult,
    LocalizedLines,
    LocalizedScriptRef,
    ScriptResult,
)
from localization.contracts.collection import CollectionSnapshot
from localization.storage.object_store import ArtifactMissingError, work_key
from localization.workflows.video_localization import SUB_TRACK_PATCH, VideoLocalizationWorkflow
from tests.replay.test_replay import _replayer
from tests.support.ad_fakes import AD_LINES, AdFakes, FakeJev
from tests.support.dub_fakes import DubFakes
from tests.support.inputs import make_input
from tests.support.localizer_fakes import LocalizerFakes
from tests.support.prep_fakes import PrepFakes
from tests.support.prep_worker import prep_workers
from tests.support.sub_track_fakes import ProjectReview, SubTrackFakes

READ = "read_source_subtitles"
TRANSLATE = "translate_subtitles"
SUB_STEPS = {READ, TRANSLATE, "build_review_project_v2"}


def project_input(**update) -> LocalizationInput:
    return make_input().model_copy(
        update={"delivery_mode": "review_project", "sub_track": True, **update}
    )


class Run:
    def __init__(self) -> None:
        self.handle: WorkflowHandle | None = None
        self.outcome: LocalizationResult | BaseException | None = None
        self.history = None

    @property
    def result(self) -> LocalizationResult:
        assert isinstance(self.outcome, LocalizationResult), self.outcome
        return self.outcome

    def events(self, kind: int, name: str | None = None) -> list:
        found = []
        scheduled: dict[int, str] = {}
        for e in self.history.events:
            if e.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                scheduled[e.event_id] = (
                    e.activity_task_scheduled_event_attributes.activity_type.name
                )
            if e.event_type != kind:
                continue
            if name is None:
                found.append(e)
                continue
            if kind == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                of = scheduled[e.event_id]
            elif kind == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
                of = scheduled[e.activity_task_completed_event_attributes.scheduled_event_id]
            elif kind == EventType.EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED:
                of = scheduled[e.activity_task_cancel_requested_event_attributes.scheduled_event_id]
            else:
                raise AssertionError(kind)
            if of == name:
                found.append(e)
        return found

    def scheduled(self) -> list[str]:
        return [
            e.activity_task_scheduled_event_attributes.activity_type.name
            for e in self.history.events
            if e.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        ]

    def patches(self) -> set[str]:
        found = set()
        for event in json.loads(self.history.to_json())["events"]:
            marker = event.get("markerRecordedEventAttributes")
            if marker and marker["markerName"] == "core_patch":
                found.add(marker["details"]["patch-data"]["payloads"][0]["data"])
        import base64

        return {json.loads(base64.b64decode(p))["id"] for p in found}


def at(event) -> datetime:
    return event.event_time.ToDatetime()


async def run_workflow(
    client: Client,
    spec: LocalizationInput,
    sub: SubTrackFakes,
    *,
    prep: PrepFakes | None = None,
    dubbing: DubFakes | None = None,
    localizing: LocalizerFakes | None = None,
    classifying: AdFakes | None = None,
    failure_seconds: float = 0.0,
) -> tuple[Run, ProjectReview]:
    run = Run()
    reviewing = ProjectReview()
    reviewing.failure_seconds = failure_seconds
    async with prep_workers(
        client,
        prep or PrepFakes(),
        localizing or LocalizerFakes(),
        dubbing=dubbing or DubFakes(),
        reviewing=reviewing,
        classifying=classifying,
        project_activities=sub.project_activities(),
        subtitle_activities=sub.subtitle_activities(),
    ):
        run.handle = await client.start_workflow(
            "VideoLocalizationWorkflow",
            spec,
            id=f"video-7001-g1-{uuid.uuid4()}",
            task_queue="workflows",
            result_type=LocalizationResult,
        )
        try:
            run.outcome = await asyncio.wait_for(run.handle.result(), timeout=60)
        except WorkflowFailureError as exc:
            run.outcome = exc
    run.history = await run.handle.fetch_history()
    return run, reviewing


async def test_the_subtitle_is_read_then_translated_while_the_voice_is_still_being_made(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes(read_seconds=0.3, translate_seconds=0.3)
    dubbing = DubFakes(batch_seconds=1.5)
    spec = project_input(
        collection=CollectionSnapshot(
            id="3f2a9c1e-5b7d-4e8a-9c21-0a1b2c3d4e5f",
            name="c",
            cover_width_pct=70,
            cover_offset_pct=-4,
        )
    )
    run, reviewing = await run_workflow(temporal_client, spec, sub, dubbing=dubbing)
    assert run.result.publish.outcome == "ready_for_review"
    names = run.scheduled()
    assert names.index("detect_subtitles") < names.index(READ) < names.index(TRANSLATE)
    assert names.count(READ) == names.count(TRANSLATE) == 1
    # The translation starts before the voice has finished speaking: compared on the clock of
    # the history, not on the order of its events.
    (translating,) = run.events(EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, TRANSLATE)
    spoken = run.events(EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED, "synthesize_segments")
    assert spoken
    assert at(translating) < max(at(e) for e in spoken)
    assert translating.event_id < max(e.event_id for e in spoken)
    # ... and it reads what was read, with the video's frame and the collection's cover box.
    ((source, ingest, geometry),) = sub.translations
    assert source.key.endswith("/source-subtitles.json")
    assert (ingest.width, ingest.height) == (1080, 1920)
    assert (geometry.width_pct, geometry.offset_pct, geometry.height_pct) == (70, -4, None)
    # The track the project is built from is both references, through the new build only.
    ((which, track),) = sub.builds
    assert which == "build_review_project_v2"
    assert track.source == source and track.script.key.endswith("/subtitle-script.v1.json")
    assert "build_review_project" not in names
    assert SUB_TRACK_PATCH in run.patches()
    assert reviewing.requests[-1].outcome == "ready_for_review"
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_a_subtitle_line_that_needs_a_person_hands_the_run_over_for_review(
    temporal_client: Client,
) -> None:
    flag = "subtitle lines [34, 35, 63] removed or unreadable (not shown)"
    sub = SubTrackFakes(sub_flags=(flag,))
    run, reviewing = await run_workflow(temporal_client, project_input(), sub)
    assert run.result.publish.outcome == "needs_human"
    assert flag in reviewing.requests[-1].reasons
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_a_video_whose_subtitle_band_was_not_found_reads_nothing_and_builds_an_empty_track(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes()
    run, _ = await run_workflow(temporal_client, project_input(), sub, prep=PrepFakes(region=None))
    assert run.result.publish.outcome == "ready_for_review"
    names = run.scheduled()
    assert READ not in names and TRANSLATE not in names
    ((which, track),) = sub.builds
    assert which == "build_review_project_v2"
    assert track.source is None and track.script is None
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_an_advertisement_is_not_read(temporal_client: Client) -> None:
    sub = SubTrackFakes()
    run, _ = await run_workflow(
        temporal_client,
        project_input(),
        sub,
        classifying=AdFakes(lines=AD_LINES, jev=FakeJev(score=0.99)),
    )
    assert run.result.publish.outcome == "skipped_ad"
    assert not SUB_STEPS & set(run.scheduled())
    assert SUB_TRACK_PATCH not in run.patches()
    assert sub.builds == []


async def test_a_run_that_does_not_ask_for_the_track_is_recorded_as_it_always_was(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes()
    run, _ = await run_workflow(temporal_client, project_input(sub_track=False), sub)
    assert run.result.publish.outcome == "ready_for_review"
    names = run.scheduled()
    assert not SUB_STEPS & set(names)
    assert SUB_TRACK_PATCH not in run.patches()
    assert [which for which, _ in sub.builds] == ["build_review_project"]
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_the_rounds_path_ignores_the_track_and_lays_the_voice_captions_out_as_before(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes()
    spec = make_input().model_copy(update={"sub_track": True})
    assert spec.delivery_mode != "review_project"
    run, _ = await run_workflow(temporal_client, spec, sub)
    assert run.result.publish.outcome == "published"
    names = run.scheduled()
    assert not SUB_STEPS & set(names)
    assert "layout_captions" in names and "render" in names
    assert SUB_TRACK_PATCH not in run.patches()
    assert sub.builds == []
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_a_voice_that_fails_cancels_the_subtitle_still_being_read(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes(read_seconds=30)
    dubbing = DubFakes(
        fail_on={("synthesize_segments", 1): ApplicationError("tts down", non_retryable=True)}
    )

    run, reviewing = await run_workflow(
        temporal_client, project_input(), sub, dubbing=dubbing, failure_seconds=2
    )
    assert isinstance(run.outcome, WorkflowFailureError)
    assert len(run.events(EventType.EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED, READ)) == 1
    assert TRANSLATE not in run.scheduled()
    assert reviewing.requests[-1].outcome == "failed"
    assert "tts down" in reviewing.requests[-1].reasons[0]


async def test_a_subtitle_that_cannot_be_translated_fails_the_run_before_the_voice_is_finished(
    temporal_client: Client,
) -> None:
    # Not marked non-retryable here: the workflow's own retry policy must refuse to ask again.
    failure = ApplicationError("a line was never answered", type="SubtitleTranslationFailed")
    sub = SubTrackFakes(read_seconds=0.2, translate_error=failure)
    dubbing = DubFakes(batch_seconds=3)
    run, reviewing = await run_workflow(temporal_client, project_input(), sub, dubbing=dubbing)
    assert isinstance(run.outcome, WorkflowFailureError)
    names = run.scheduled()
    # Stopped while the voice was still being synthesized: nothing was assembled, laid out or built.
    assert not {"assemble_audio", "layout_captions", "build_review_project_v2"} & set(names)
    assert sub.calls[TRANSLATE] == 1
    assert reviewing.requests[-1].outcome == "failed"
    assert "SubtitleTranslationFailed" in reviewing.requests[-1].reasons[0]
    assert sub.builds == []


async def test_a_subtitle_that_cannot_be_read_fails_the_run(temporal_client: Client) -> None:
    sub = SubTrackFakes(read_error=ApplicationError("the reader is down", non_retryable=True))
    run, reviewing = await run_workflow(temporal_client, project_input(), sub)
    assert isinstance(run.outcome, WorkflowFailureError)
    assert TRANSLATE not in run.scheduled()
    assert reviewing.requests[-1].outcome == "failed"
    assert sub.builds == []


async def replaced_band_run(client: Client, sub: SubTrackFakes) -> tuple[Run, PrepFakes]:
    """The Localizer finds the subtitle document gone and the subtitles are detected again, into
    the same key (the detection always writes round 0)."""
    runs: list[int] = []

    @activity.defn(name="assemble_script")
    async def assemble_script(
        spec: LocalizationInput,
        transcript_key: str,
        subtitle_key: str,
        lines: LocalizedLines,
        round: int = 0,
        version: int = 1,
    ) -> ScriptResult:
        runs.append(1)
        if len(runs) == 1:
            raise ArtifactMissingError(subtitle_key, "detect_subtitles")
        return ScriptResult(
            script=LocalizedScriptRef(
                script_key=work_key(spec.aweme_id, round, f"script.v{version}.json"),
                version=version,
            ),
            needs_human=False,
            flagged_segment_ids=(),
        )

    prep = PrepFakes()
    run, _ = await run_workflow(
        client,
        project_input(),
        sub,
        prep=prep,
        localizing=LocalizerFakes(assemble=assemble_script),
    )
    return run, prep


async def test_a_band_detected_again_while_it_is_being_read_is_read_again(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes(read_seconds=1.0)
    run, prep = await replaced_band_run(temporal_client, sub)
    assert run.result.publish.outcome == "ready_for_review"
    assert prep.calls["detect_subtitles"] == 2
    # The read of the old band was stopped, the new one was translated once and built from.
    assert [t.subtitle_key for t in sub.reads] == ["work/7001/r0/subtitles.json"] * 2
    assert len(run.events(EventType.EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED, READ)) == 1
    assert Counter(run.scheduled())[TRANSLATE] == 1
    ((_, track),) = sub.builds
    assert track.source is not None and track.script is not None
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_a_subtitle_document_lost_to_the_read_is_mended_by_the_detection_run_again(
    temporal_client: Client,
) -> None:
    """The read finds the document gone before the Localizer does: the run is not failed for it,
    the detection the Localizer's own loss triggers makes the document again and the read is
    started over."""
    sub = SubTrackFakes(lose_first_read=True)
    run, prep = await replaced_band_run(temporal_client, sub)
    assert run.result.publish.outcome == "ready_for_review"
    assert prep.calls["detect_subtitles"] == 2
    assert sub.calls[READ] == 2 and sub.calls[TRANSLATE] == 1
    ((which, track),) = sub.builds
    assert which == "build_review_project_v2" and track.script is not None
    await _replayer(VideoLocalizationWorkflow).replay_workflow(run.history)


async def test_a_run_cancelled_from_outside_cancels_the_subtitle_steps(
    temporal_client: Client,
) -> None:
    sub = SubTrackFakes(read_seconds=30)
    dubbing = DubFakes(batch_seconds=30)
    run = Run()
    reviewing = ProjectReview()
    async with prep_workers(
        temporal_client,
        PrepFakes(),
        LocalizerFakes(),
        dubbing=dubbing,
        reviewing=reviewing,
        project_activities=sub.project_activities(),
        subtitle_activities=sub.subtitle_activities(),
    ):
        run.handle = await temporal_client.start_workflow(
            "VideoLocalizationWorkflow",
            project_input(),
            id=f"video-7001-g1-{uuid.uuid4()}",
            task_queue="workflows",
        )
        while not sub.calls[READ] or not dubbing.calls["synthesize_segments"]:
            await asyncio.sleep(0.1)
        await run.handle.cancel()
        with pytest.raises(WorkflowFailureError):
            await asyncio.wait_for(run.handle.result(), timeout=30)
    run.history = await run.handle.fetch_history()
    assert len(run.events(EventType.EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED, READ)) == 1
    assert sub.builds == []
