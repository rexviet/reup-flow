"""One process, one `Worker` per task queue.

    python -m localization.workers.run agents   # workflows, llm, io, stt, tts, voice_check
    python -m localization.workers.run media    # media, render

Each queue is its own `Worker`, so each has its own concurrency limit. `workflows`
carries only the workflow and depends on nothing external: a VoiceStudio outage
cannot stop a workflow task from being delivered.
"""

import asyncio
import functools
import logging
import signal
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import httpx
from pydantic_ai.durable_exec.temporal import AgentPlugin
from temporalio.client import Client
from temporalio.worker import Worker

from localization.activities.agent_context import AgentContextActivities
from localization.activities.assemble_audio import AssembleAudioActivity
from localization.activities.assemble_script import AssembleScriptActivity
from localization.activities.check_voice import CheckVoiceActivity, SileroSpeechDetector
from localization.activities.classify_video import ClassifyVideoActivity
from localization.activities.complete_transcript import CompleteTranscriptActivity
from localization.activities.detect_singing import DetectSingingActivity
from localization.activities.detect_subtitles import DetectSubtitlesActivity
from localization.activities.detect_watermarks import DetectWatermarksActivity
from localization.activities.dub_script import DubScriptActivities
from localization.activities.dubber_ports import StoreDubberPorts
from localization.activities.glossary import GlossaryStore
from localization.activities.ingest import IngestActivity
from localization.activities.layout_captions import FontMeter, LayoutCaptionsActivity
from localization.activities.localizer_ports import StorePorts
from localization.activities.persist import PersistActivity
from localization.activities.plan_slots import PlanSlotsActivity
from localization.activities.publish import PublishActivity, RunStore
from localization.activities.read_lyrics import ReadLyricsActivity
from localization.activities.render import RenderActivity
from localization.activities.review_project import ReviewProjectActivity
from localization.activities.review_render import ReviewRenderActivity
from localization.activities.revoice_caption import RevoiceActivities
from localization.activities.skip_bypass import SkipBypasses
from localization.activities.slot_script import SlotScriptActivity
from localization.activities.source_audio import SourceAudioActivities
from localization.activities.source_evidence import SourceEvidenceActivity
from localization.activities.synthesize import SynthesizeActivities, Synthesizer
from localization.activities.transcribe import TranscribeActivity
from localization.activities.vbee_stt import VbeeSttActivity
from localization.activities.voice_rate import VoiceRateActivity, VoiceRateStore
from localization.agents import dubber as dubber_module
from localization.agents.answer_only import AnswerOnlyModel
from localization.agents.localizer import bind_ports
from localization.agents.temporal import (
    DUBBER_MODEL_ALIAS,
    bind_model_factory,
    dubber,
    dubber_code,
    dubber_repair_agent,
    dubber_single_agent,
    localizer,
    localizer_repair_agent,
    localizer_single_agent,
    slot_shortener_agent,
    slot_shortener_repair_agent,
)
from localization.config import ConfigError, Settings, load_settings
from localization.observability.agent_tracing import instrument_agents
from localization.observability.llm_calls import LlmCallRecorder
from localization.observability.llm_usage import Recorder
from localization.observability.reported_cost import ReportedCostModel
from localization.observability.scores import LangfuseScores
from localization.observability.tracing import init_tracing
from localization.providers.base import SttProvider, TtsProvider
from localization.providers.jev import jev_for
from localization.providers.llm import model_for, openrouter_client
from localization.providers.registry import Providers, build_media_providers, build_providers
from localization.providers.tts_router import ConfiguredVoices, TtsByProvider
from localization.storage.object_store import ObjectStore
from localization.temporal.client import connect
from localization.workers.health import VoiceStudioHealth
from localization.workflows.revoice_caption import RevoiceBatchWorkflow, RevoiceCaptionWorkflow
from localization.workflows.vbee_dubbing import VbeeDubbingWorkflow
from localization.workflows.video_localization import (
    INGEST_QUEUE,
    RENDER_QUEUE,
    VOICE_CHECK_QUEUE,
    WATERMARK_QUEUE,
    VideoLocalizationWorkflow,
)

log = logging.getLogger(__name__)

GRACEFUL_SHUTDOWN_SECONDS = 60


@dataclass(frozen=True)
class QueueSpec:
    name: str
    limit: int | None = None
    workflows: Sequence[type] = ()
    activities: Sequence[Callable] = field(default_factory=tuple)
    plugins: Sequence[Any] = ()


def build_worker(client: Client, spec: QueueSpec) -> Worker:
    """The one place a queue's concurrency limit is applied."""
    return Worker(
        client,
        task_queue=spec.name,
        workflows=list(spec.workflows),
        activities=list(spec.activities),
        plugins=list(spec.plugins),
        max_concurrent_activities=spec.limit,
        # On shutdown, in-flight activities get this long to finish before they are
        # cancelled; compose's stop_grace_period is longer, so a deploy does not
        # kill a separation or a transcription halfway.
        graceful_shutdown_timeout=timedelta(seconds=GRACEFUL_SHUTDOWN_SECONDS),
    )


def _database_url(settings: Settings) -> str:
    url = settings.loc_database_url
    return url.get_secret_value() if url is not None else ""


def queue_specs(
    role: str,
    settings: Settings,
    store: ObjectStore,
    providers: Providers,
    engine: Callable[[], str | None] = lambda: None,
    llm_http: httpx.AsyncClient | None = None,
    recorder: Recorder | None = None,
) -> list[QueueSpec]:
    """A queue with nothing to run gets no worker. `engine` names the speech engine
    VoiceStudio reports as active; it is part of a measured voice's identity."""
    if role == "ingest":
        # The separation on its own, for a worker on the host where Demucs can use the GPU.
        ingest = IngestActivity(store, providers.demucs)
        marks = DetectWatermarksActivity(store, threads=settings.watermark_threads)
        return [
            QueueSpec(INGEST_QUEUE, settings.ingest_concurrency, activities=[ingest.ingest]),
            # One search at a time, on WATERMARK_THREADS of the host's cores.
            QueueSpec(WATERMARK_QUEUE, 1, activities=[marks.detect_watermarks]),
        ]
    if role == "media":
        ingest = IngestActivity(store, providers.demucs)
        assemble_audio = AssembleAudioActivity(
            store,
            loudness_lufs=settings.loudness_lufs,
            true_peak_dbtp=settings.true_peak_dbtp,
            original_voice_gain=settings.original_voice_gain,
        )
        layout = LayoutCaptionsActivity(
            store,
            font_path=settings.caption_font_path,
            cover_color=settings.cover_color,
            cover_opacity=settings.cover_opacity,
        )
        render = RenderActivity(store, font_path=settings.caption_font_path)
        revoice = RevoiceActivities(
            store,
            target=settings.loudness_lufs,
            peak=settings.true_peak_dbtp,
            original_voice_gain=settings.original_voice_gain,
        )
        return [
            QueueSpec(
                "media",
                settings.media_concurrency,
                activities=[
                    ingest.ingest,
                    # For runs recorded before the search moved to the host.
                    DetectWatermarksActivity(store).detect_watermarks,
                    assemble_audio.assemble_audio,
                    # A subtitles-only run's track: the source's sound, decoded once.
                    SourceAudioActivities(store).source_audio,
                    layout.layout_captions,
                    revoice.mix,
                    revoice.mix_batch,
                ],
            ),
            # Its own queue and limit: a render does not wait behind separations, and
            # RENDER_CONCURRENCY bounds the encoders running at once.
            QueueSpec(RENDER_QUEUE, settings.render_concurrency, activities=[render.render]),
        ]
    if role == "agents":
        transcribe = TranscribeActivity(
            store, providers.stt, chunked=settings.voice_provider == "voicestudio"
        )
        detect = DetectSubtitlesActivity(store, providers.ocr)
        database_url = _database_url(settings)
        assemble = AssembleScriptActivity(store)
        # One synthesizer and clip cache for both pipelines: a voice is spoken by the
        # provider it belongs to, and the Vbee voice a run names by a marker is the
        # configured one.
        tts = speech_provider(providers)
        resolve = ConfiguredVoices(settings.vbee_voice_id).resolve
        voice_rate = VoiceRateActivity(
            tts,
            VoiceRateStore(database_url),
            model=settings.tts_model,
            engine=engine,
            resolve=resolve,
        )
        synthesis = SynthesizeActivities(
            store,
            tts,
            model=settings.tts_model,
            engine=engine,
            resolve=resolve,
            hear=providers.hear,
        )
        dub = DubScriptActivities(store, synthesis.synthesizer)
        revoice = RevoiceActivities(store, synthesis.synthesizer)
        # One Jev client for the process, built on first use: the ad check and the review
        # share it.
        jev = functools.cache(lambda: jev_for(settings))
        review = ReviewRenderActivity(
            store,
            providers.ocr,
            lambda: model_for("reviewer", settings, llm_http),
            loudness_lufs=settings.loudness_lufs,
            true_peak_dbtp=settings.true_peak_dbtp,
            mode=settings.reviewer_mode,
            jev=jev,
            recorder=recorder,
            font_path=settings.caption_font_path,
        )
        classify = ClassifyVideoActivity(
            store,
            jev,
            threshold=settings.ad_gate_threshold,
            enabled=settings.ad_gate_enabled,
            recorder=recorder,
            bypassed=SkipBypasses(database_url),
        )
        publish = PublishActivity(
            store, RunStore(database_url), LangfuseScores.from_settings(settings)
        )
        project = ReviewProjectActivity(
            store,
            font_path=settings.caption_font_path,
            model=settings.tts_model,
            cover_color=settings.cover_color,
            cover_opacity=settings.cover_opacity,
        )
        # The agents' model requests (`llm`) and tools (`io`, and the Dubber's
        # `synthesize` on `tts`) are activities of the agents; their plugins register
        # them on each queue's worker.
        # The one-request mode has its own agents (the answer and its repair, for each of
        # the two), so each model request is recorded under its own stage; so has the
        # Dubber that writes code.
        agents = [
            AgentPlugin(a)
            for a in (
                localizer,
                dubber,
                dubber_code,
                localizer_single_agent,
                localizer_repair_agent,
                dubber_single_agent,
                dubber_repair_agent,
                slot_shortener_agent,
                slot_shortener_repair_agent,
            )
        ]
        agent_context = AgentContextActivities(settings.localizer_mode, settings.dubber_mode)
        source_evidence = SourceEvidenceActivity(store, providers.subtitles)
        # The hybrid reader's host OCR also finds where the dialogue is when the detected
        # band does not show what is heard.
        complete = CompleteTranscriptActivity(
            store, providers.subtitles, getattr(providers.subtitles, "ocr", None)
        )
        lyrics = ReadLyricsActivity(store, providers.ocr)
        singing = DetectSingingActivity(
            store,
            providers.singing,
            frozenset(
                name.strip() for name in settings.whole_song_collections.split(",") if name.strip()
            ),
        )
        check_voice = CheckVoiceActivity(
            store,
            SileroSpeechDetector(),
            min_speech_share=settings.voice_check_min_speech_share,
            enabled=settings.voice_check_enabled,
        )
        hear = VbeeSttActivity(store, providers.vbee_stt)
        return [
            QueueSpec(
                "workflows",
                workflows=[
                    VideoLocalizationWorkflow,
                    VbeeDubbingWorkflow,
                    RevoiceCaptionWorkflow,
                    RevoiceBatchWorkflow,
                ],
            ),
            # The Reviewer's model requests are made inside `review_before_render` and
            # `review_render`, which is why they live here and not on a queue of their own;
            # so is the ad check's one Jev call.
            QueueSpec(
                "llm",
                settings.llm_concurrency,
                activities=[
                    review.review_before_render,
                    review.review_render,
                    classify.classify_video,
                ],
                plugins=agents,
            ),
            QueueSpec(
                "io",
                settings.io_concurrency,
                activities=[
                    detect.detect_subtitles,
                    complete.complete_transcript,
                    singing.detect_singing,
                    lyrics.read_lyrics,
                    PersistActivity(store).persist_json,
                    assemble.assemble_script,
                    agent_context.localizer_context,
                    source_evidence.collect,
                    agent_context.dubber_context,
                    agent_context.dubber_setup,
                    synthesis.voice_profile,
                    synthesis.plan_synthesis,
                    dub.measure_fit,
                    dub.segment_room,
                    dub.write_dubbed_script,
                    dub.commit_dub,
                    publish.publish,
                    project.capture_review_source,
                    project.build_review_project,
                    revoice.commit,
                    revoice.commit_batch,
                    revoice.failed,
                    # The Vbee dubbing workflow's steps that are not shared with the other.
                    PlanSlotsActivity(store).plan_slots,
                    SlotScriptActivity(store).write_slot_script,
                    dub.clip_durations,
                    review.review_dub,
                    # A subtitles-only run's steps that are not shared with the others.
                    SourceAudioActivities(store).empty_transcript,
                    SourceAudioActivities(store).keep_original_dub,
                ],
                plugins=agents,
            ),
            # Every run starts with the voice check, so it has a queue of its own: it never
            # waits behind a subtitle detection on `io` or a separation on `media`.
            QueueSpec(
                VOICE_CHECK_QUEUE,
                settings.voice_check_concurrency,
                activities=[check_voice.check_voice],
            ),
            # Speech to text, local or Vbee's: STT_CONCURRENCY bounds the jobs at once.
            QueueSpec(
                "stt",
                settings.stt_concurrency,
                activities=[transcribe.transcribe, hear.vbee_stt],
            ),
            QueueSpec(
                "tts",
                settings.tts_concurrency,
                activities=[
                    voice_rate.voice_rate,
                    synthesis.synthesize_segments,
                    revoice.synthesize,
                    revoice.synthesize_cue,
                ],
                plugins=agents,
            ),
        ]
    raise ConfigError(f"unknown worker role {role!r}; expected 'agents' or 'media'")


def speech_provider(providers: Providers) -> TtsByProvider:
    """The TTS every speaking activity of the agents worker uses: a voice goes to the
    provider it belongs to."""
    return TtsByProvider(providers.tts, providers.vbee_tts, providers.zerotts_tts)


def runnable(specs: Sequence[QueueSpec]) -> list[QueueSpec]:
    return [s for s in specs if s.workflows or s.activities or s.plugins]


def check_caption_font(path: str) -> None:
    """The Jev review measures captions with the font the renderer draws with. A worker
    without it would render a whole video and only then fail the review."""
    try:
        FontMeter(path).width("Aa", 32)
    except OSError:
        raise ConfigError(
            f"CAPTION_FONT_PATH {path!r} is not a readable font file; the agents worker "
            "needs the caption font mounted (./assets/fonts at /assets/fonts)"
        ) from None


def bind_agent_runtime(
    settings: Settings,
    store: ObjectStore,
    tts: TtsProvider | None = None,
    llm_http: httpx.AsyncClient | None = None,
    hear: SttProvider | None = None,
) -> None:
    """What the agents' activities need on this process: the models that answer their
    requests and the ports their tools use. Refuses to start without them, so a
    missing setting is found at startup and not on the first video."""
    if settings.loc_database_url is None:
        raise ConfigError("LOC_DATABASE_URL is not set")
    # The durable agents' models return the cost OpenRouter reports, for their spans.
    model = ReportedCostModel(
        AnswerOnlyModel(
            model_for("localizer", settings, llm_http),
            reasoning_off=settings.localizer_reasoning == "off",
        )
    )
    bind_model_factory(lambda: model)
    bind_ports(StorePorts(store, GlossaryStore(_database_url(settings))))
    if settings.reviewer_mode == "llm":
        # The Reviewer's model is built per review; check now that it can be.
        model_for("reviewer", settings, llm_http)
    else:
        if settings.openrouter_api_key is None:
            raise ConfigError("OPENROUTER_API_KEY is not set")
        check_caption_font(settings.caption_font_path)
    dubber_model = ReportedCostModel(
        AnswerOnlyModel(
            model_for("dubber", settings, llm_http),
            reasoning_off=settings.dubber_reasoning == "off",
        )
    )
    bind_model_factory(lambda: dubber_model, DUBBER_MODEL_ALIAS)
    if tts is not None:
        synthesizer = Synthesizer(
            store,
            tts,
            model=settings.tts_model,
            resolve=ConfiguredVoices(settings.vbee_voice_id).resolve,
            hear=hear,
        )
        dubber_module.bind_ports(StoreDubberPorts(store, synthesizer))


# The queues whose activities call VoiceStudio (speech to text and text to speech).
VOICE_QUEUES = frozenset({"stt", "tts"})


def split_voice_queues(
    role: str, specs: Sequence[QueueSpec], voice_queues_on_host: bool
) -> list[QueueSpec]:
    """Which of the agents' queues this process serves. The `voice` role serves only the
    speech queues. The `agents` role serves all of them, except the speech queues when a
    `voice` worker is run on the host (`VOICE_QUEUES_ON_HOST`)."""
    if role == "voice":
        return [s for s in specs if s.name in VOICE_QUEUES]
    if role == "agents" and voice_queues_on_host:
        return [s for s in specs if s.name not in VOICE_QUEUES]
    return list(specs)


async def serve(role: str) -> int:
    settings = load_settings()
    provider = init_tracing(settings, f"localization-worker-{role}")
    if provider is not None:
        instrument_agents(provider, include_content=settings.trace_agent_content)
    client = await connect(settings.temporal_address, settings.temporal_namespace)
    if role not in ("agents", "media", "voice", "ingest"):
        raise ConfigError(
            f"unknown worker role {role!r}; expected 'agents', 'media', 'voice' or 'ingest'"
        )
    # `voice` is the agents' process restricted to the speech queues: it builds the same
    # providers and runtime, and serves only `stt` and `tts`.
    agents_process = role in ("agents", "voice")
    # One HTTP client for every OpenRouter request of this process: its response hook
    # records what each request cost, on its span and in `localization.llm_calls`.
    recorder = (
        LlmCallRecorder(_database_url(settings))
        if agents_process and settings.loc_database_url
        else None
    )
    llm_http = openrouter_client(recorder) if agents_process else None
    providers = (
        build_providers(settings, llm_http=llm_http)
        if agents_process
        else build_media_providers(settings)
    )
    store = ObjectStore.from_settings(settings)
    health = VoiceStudioHealth.from_settings(settings) if agents_process else None
    if agents_process:
        bind_agent_runtime(settings, store, speech_provider(providers), llm_http, providers.hear)
    specs = runnable(
        queue_specs(
            "agents" if role == "voice" else role,
            settings,
            store,
            providers,
            engine=(lambda: health.state.engine) if health is not None else (lambda: None),
            llm_http=llm_http,
            recorder=recorder,
        )
    )
    specs = split_voice_queues(role, specs, settings.voice_queues_on_host)
    workers = [build_worker(client, spec) for spec in specs]
    log.info("worker %s serving queues %s", role, [s.name for s in specs])

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    health_task = asyncio.ensure_future(health.run()) if health is not None else None
    code = await supervise(workers, stop)
    if health_task is not None:
        health_task.cancel()
        await asyncio.gather(health_task, return_exceptions=True)
    return code


async def _shutdown(worker: Worker) -> None:
    try:
        await worker.shutdown()
    except Exception:  # noqa: BLE001 - shutting down the rest matters more
        log.exception("a worker did not shut down cleanly")


async def supervise(workers: Sequence[Worker], stop: asyncio.Event) -> int:
    """Runs the workers until `stop` is set (exit 0) or one of them dies (exit 1).

    A dead `Worker.run()` leaves its queue unserved, and the others would keep the
    process alive looking healthy; exiting non-zero lets the container restart."""
    tasks = [asyncio.ensure_future(w.run()) for w in workers]
    stopped = asyncio.ensure_future(stop.wait())
    await asyncio.wait([*tasks, stopped], return_when=asyncio.FIRST_COMPLETED)
    died = [t for t in tasks if t.done()]
    for task in died:
        if task.exception() is not None:
            log.error("a worker stopped: %r", task.exception())
        else:
            log.error("a worker returned before shutdown")
    stopped.cancel()
    # Concurrently: each worker drains for up to the graceful period, and the
    # container's stop_grace_period covers one period, not one per queue.
    await asyncio.gather(*(_shutdown(w) for w in workers))
    await asyncio.gather(*tasks, return_exceptions=True)
    return 1 if died else 0


def main(argv: Sequence[str]) -> int:
    logging.basicConfig(level=logging.INFO)
    if len(argv) != 1:
        usage = "usage: python -m localization.workers.run agents|media|voice|ingest"
        print(usage, file=sys.stderr)
        return 2
    return asyncio.run(serve(argv[0]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
