"""The outfit worker loop against a downloader double that keeps real claim state, with the
real muse2api provider against the muse2api double, and real ffmpeg media. Nothing here
reaches a network or spends provider credit."""

import asyncio
import io
import os
import signal
from pathlib import Path

import httpx
import pytest
from PIL import Image
from pydantic import SecretStr

from localization.activities.ffmpeg import probe_video
from localization.config import ConfigError
from localization.outfit.downloader_client import DownloaderClient
from localization.outfit.settings import OutfitSettings
from localization.outfit.worker import (
    OutfitWorker,
    Providers,
    check_env,
    compose_env,
    install_signal_handlers,
    sweep_temp_folders,
)
from tests.outfit.downloader_double import API_KEY, DownloaderDouble, FakeJob
from tests.outfit.muse2api_double import BASE_URL, KEY, Muse2ApiDouble, _multipart
from tests.outfit.test_steps import _clip, _colour, _frames, _nearest


def _image(
    colour: tuple[int, int, int], fmt: str = "PNG", size: tuple[int, int] = (8, 16)
) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, colour).save(out, format=fmt)
    return out.getvalue()


CHARACTER = _image((200, 10, 10))
OUTFIT = _image((10, 200, 10))
EDITED = _image((90, 90, 90), "WEBP", (50, 88))


@pytest.fixture
def down() -> DownloaderDouble:
    return DownloaderDouble()


@pytest.fixture
def muse() -> Muse2ApiDouble:
    return Muse2ApiDouble(image=EDITED)


@pytest.fixture
def workdir(tmp_path: Path) -> Path:
    path = tmp_path / "work"
    path.mkdir()
    return path


def _worker(down: DownloaderDouble, muse: Muse2ApiDouble, workdir: Path, **kwargs) -> OutfitWorker:
    settings = OutfitSettings(
        muse2api_base_url=BASE_URL,
        muse2api_api_key=SecretStr(KEY),
        muse2api_poll_seconds=kwargs.pop("muse_poll", 0.001),
        muse2api_video_timeout_seconds=kwargs.pop("muse_deadline", 5.0),
        muse2api_video_max_wait_seconds=kwargs.pop("muse_max_wait", 10.0),
        muse2api_image_download_seconds=kwargs.pop("muse_image_download", 5.0),
    )
    options = {"poll_seconds": 0.001, "transient_pause": 0.001} | kwargs
    return OutfitWorker(
        DownloaderClient(down.client(), API_KEY, retry_pause=0.001),
        Providers(settings, muse.client()),
        workdir=workdir,
        **options,
    )


def _image_job(down: DownloaderDouble, **kwargs) -> FakeJob:
    keys = [
        down.put("outfit/p/uploads/character.png", CHARACTER, "image/png"),
        down.put("outfit/p/uploads/outfit-1.png", OUTFIT, "image/png"),
    ]
    return down.add_job("image", {"prompt": "START", "inputs": keys}, keys, **kwargs)


def _video_bytes(tmp_path: Path) -> bytes:
    return _clip(tmp_path / "generated.mp4", cb=90, size="64x112", seconds=1).read_bytes()


def _video_job(down: DownloaderDouble) -> FakeJob:
    key = down.put("outfit/p/j/u/output.webp", EDITED, "image/webp")
    spec = {"prompt": "DANCE", "inputs": [key], "seconds": 8, "size": "720x1280"}
    return down.add_job("video", spec, [key])


def _video_polls(muse: Muse2ApiDouble) -> int:
    return sum(1 for r in muse.requests if r.method == "GET" and "/v1/videos/" in r.url.path)


# -- each kind, end to end -------------------------------------------------------------------


async def test_an_image_job_runs_end_to_end(down, muse, workdir) -> None:
    job = _image_job(down)
    worker = _worker(down, muse, workdir)

    assert await worker.step() is True

    assert job.state == "done"
    assert job.output == EDITED
    assert job.meta == {"width": 50, "height": 88}
    # Both inputs were fetched, in order, under the claim the job was handed out with.
    claim = down.results[0][2]["claim"]
    assert [(i, c) for _, c, i in down.input_fetches] == [(0, claim), (1, claim)]
    # ...and reached the gateway in that order.
    sent = [p.data for p in muse.edits[0] if p.name == "image[]"]
    assert sent == [CHARACTER, OUTFIT]
    assert [p.data.decode() for p in muse.edits[0] if p.name == "prompt"] == ["START"]
    assert list(workdir.iterdir()) == []


async def test_a_video_job_renews_its_lease_while_the_provider_polls(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 6
    job = _video_job(down)
    seen: list[str] = []
    down.on_heartbeat = lambda j: seen.extend(t["status"] for t in muse._tasks.values())
    worker = _worker(down, muse, workdir, muse_poll=0.02, heartbeat_seconds=0.01)

    assert await worker.step() is True

    assert job.state == "done", job.error
    assert job.output == muse.video
    assert job.meta["width"] == 64 and job.meta["height"] == 112
    assert job.meta["fps"] == pytest.approx(24)
    assert job.meta["duration"] == pytest.approx(1.0, abs=0.05)
    assert len(down.heartbeats) >= 2
    assert {(c, s) for _, c, s in down.heartbeats} == {(down.results[0][2]["claim"], 200)}
    # The renewals happened while the gateway was still generating.
    assert "running" in seen
    assert len(muse.videos) == 1
    assert list(workdir.iterdir()) == []


async def test_a_frame_job_takes_the_frame_at_the_users_cut(down, muse, workdir, tmp_path) -> None:
    video = _clip(tmp_path / "clip.mp4", cb=90, size="64x112", seconds=2)
    key = down.put("outfit/p/j/u/output.mp4", video.read_bytes(), "video/mp4")
    # Between frames 24 (1.0 s) and 25: the frame shown at the cut is 24.
    job = down.add_job("frame", {"inputs": [key], "seconds": 1.03}, [key], provider=None)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert job.meta == {"width": 64, "height": 112}
    out = tmp_path / "frame.png"
    out.write_bytes(job.output)
    assert _nearest(_colour(out), _frames(video, tmp_path / "frames")) == 24
    assert list(workdir.iterdir()) == []


async def test_a_concat_job_joins_the_clips_at_their_cuts(down, muse, workdir, tmp_path) -> None:
    first = _clip(tmp_path / "a.mp4", cb=90, size="64x112", seconds=2)
    second = _clip(tmp_path / "b.mp4", cb=170, size="64x112", seconds=2)
    keys = [
        down.put("outfit/p/a/u/output.mp4", first.read_bytes(), "video/mp4"),
        down.put("outfit/p/b/u/output.mp4", second.read_bytes(), "video/mp4"),
    ]
    clips = [
        {"video_key": keys[0], "cut_seconds": 1.0},
        {"video_key": keys[1], "cut_seconds": None},
    ]
    job = down.add_job(
        "concat", {"inputs": keys, "clips": clips, "transition": "cut"}, keys, provider=None
    )

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    out = tmp_path / "joined.mp4"
    out.write_bytes(job.output)
    info = probe_video(out)
    assert (info.width, info.height) == (64, 112)
    assert job.meta["duration"] == pytest.approx(3.0, abs=0.05)
    assert job.meta["duration"] == pytest.approx(info.duration_ms / 1000, abs=0.01)
    assert job.meta["fps"] == pytest.approx(24)
    assert list(workdir.iterdir()) == []


# -- failures ------------------------------------------------------------------------------


async def test_a_permanent_provider_error_fails_the_job_at_once(down, muse, workdir) -> None:
    muse.image_error = (502, "upstream_auth_failed", "muse.ai session expired")
    job = _image_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert "session" in job.error.lower()
    assert KEY not in job.error
    assert len(muse.edits) == 1
    assert list(workdir.iterdir()) == []


async def test_a_transient_provider_error_is_tried_again_under_the_same_claim(
    down, muse, workdir
) -> None:
    original = muse.handle

    def glitch_once(request: httpx.Request) -> httpx.Response:
        muse.image_error = (502, "upstream_glitch", "try again") if not muse.edits else None
        return original(request)

    muse.handle = glitch_once
    job = _image_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert len(muse.edits) == 2
    assert job.attempts == 1
    assert len(down.input_fetches) == 2  # fetched once, used for both tries


async def test_a_transient_error_that_persists_fails_the_job_after_three_tries(
    down, muse, workdir
) -> None:
    muse.image_error = (502, "upstream_glitch", "try again")
    job = _image_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert len(muse.edits) == 3
    assert list(workdir.iterdir()) == []


@pytest.mark.parametrize("code", ["upstream_error", "internal_error"])
async def test_a_failed_provider_task_is_not_tried_again(
    down, muse, workdir, tmp_path, code: str
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.video_outcome = "failed"
    muse.task_error = {"message": "browser error", "code": code}
    job = _video_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert len(muse.videos) == 1


async def test_a_task_cancelled_by_a_gateway_restart_is_not_tried_again(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.video_outcome = "cancelled"
    job = _video_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert len(muse.videos) == 1


# -- a paid task is never submitted again by the worker ----------------------------------------


def _polled_task_ids(muse: Muse2ApiDouble) -> set[str]:
    return {
        r.url.path.removeprefix("/v1/videos/")
        for r in muse.requests
        if r.method == "GET" and r.url.path.startswith("/v1/videos/")
    }


async def test_a_video_past_its_deadline_keeps_polling_the_same_task(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 15
    job = _video_job(down)
    worker = _worker(
        down, muse, workdir, muse_poll=0.01, muse_deadline=0.03, heartbeat_seconds=0.01
    )

    assert await worker.step() is True

    assert job.state == "done", job.error
    assert len(muse.videos) == 1
    assert _polled_task_ids(muse) == set(muse._tasks)
    assert len(down.heartbeats) >= 2


async def test_a_video_never_ready_fails_at_the_cap_with_its_task_id(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.video_outcome = "never"
    job = _video_job(down)
    worker = _worker(down, muse, workdir, muse_poll=0.01, muse_deadline=0.03, muse_max_wait=0.2)

    assert await asyncio.wait_for(worker.step(), 5) is True

    assert job.state == "failed"
    assert len(muse.videos) == 1
    (task_id,) = muse._tasks
    assert task_id in job.error
    assert "not ready" in job.error


@pytest.mark.parametrize("code", ["interrupted", "upstream_glitch", "upstream_quota_exhausted"])
async def test_a_failed_task_with_a_retryable_code_is_not_submitted_again(
    down, muse, workdir, tmp_path, code: str
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.video_outcome = "failed"
    muse.task_error = {"message": "upstream trouble", "code": code}
    job = _video_job(down)

    assert await asyncio.wait_for(_worker(down, muse, workdir).step(), 5) is True

    assert job.state == "failed"
    assert len(muse.videos) == 1
    (task_id,) = muse._tasks
    assert task_id in job.error


async def test_a_video_submit_that_fails_before_a_task_exists_is_tried_again(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    original = muse.handle
    dropped: list[httpx.Request] = []

    def drop_first_submit(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/videos" and not dropped:
            dropped.append(request)
            raise httpx.ConnectError("connection refused", request=request)
        return original(request)

    muse.handle = drop_first_submit
    job = _video_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert len(dropped) == 1
    assert len(muse.videos) == 1


async def test_an_edited_image_whose_download_fails_once_is_fetched_again(
    down, muse, workdir
) -> None:
    muse.image_answer = "url"
    muse.dropped_media = 1
    job = _image_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert job.output == EDITED
    assert len(muse.edits) == 1
    assert len([r for r in muse.requests if r.url.path.startswith("/v1/media/")]) == 2


async def test_an_edited_image_whose_download_keeps_failing_is_not_edited_again(
    down, muse, workdir
) -> None:
    muse.image_answer = "url"
    muse.dropped_media = 10_000
    job = _image_job(down)
    worker = _worker(down, muse, workdir, muse_poll=0.01, muse_image_download=0.1)

    assert await asyncio.wait_for(worker.step(), 5) is True

    assert job.state == "failed"
    assert "not edited again" in job.error
    assert len(muse.edits) == 1


# -- a job handed out again after its worker died resumes the paid task --------------------


async def _run_until(worker: OutfitWorker, done, timeout: float = 5.0) -> None:
    """Runs one step of `worker` and kills it (as SIGKILL would: nothing posted, nothing
    cleaned up by the worker) once `done()` holds."""
    step = asyncio.create_task(worker.step())
    async with asyncio.timeout(timeout):
        while not done():
            assert not step.done(), "the step ended before the kill"
            await asyncio.sleep(0.001)
    step.cancel()
    with pytest.raises(asyncio.CancelledError):
        await step


async def test_a_video_task_id_is_stored_with_the_downloader_right_after_submit(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    job = _video_job(down)
    polls_at_report: list[int] = []

    def watch(request: httpx.Request) -> None:
        if request.url.path.endswith("/provider-task"):
            polls_at_report.append(_video_polls(muse))

    down.fault = watch

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    (task_id,) = muse._tasks
    claim = down.results[0][2]["claim"]
    assert down.task_reports == [(job.id, claim, task_id, 200)]
    assert job.provider_task_id == task_id
    assert polls_at_report == [0]  # reported before the task was polled at all


async def test_a_worker_killed_mid_poll_leaves_a_job_the_next_claim_resumes_without_paying(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 10_000
    job = _video_job(down)

    await _run_until(_worker(down, muse, workdir, muse_poll=0.005), lambda: _video_polls(muse) >= 2)
    assert len(muse.videos) == 1
    (task_id,) = muse._tasks
    assert job.provider_task_id == task_id
    assert job.state == "running" and down.results == []

    # The lease runs out; the task finishes upstream meanwhile; a fresh worker claims the job.
    down.lease_runs_out(job)
    muse.running_polls = 0
    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert job.attempts == 2
    assert job.output == muse.video
    assert len(muse.videos) == 1  # exactly one paid submit across the kill
    assert _polled_task_ids(muse) == {task_id}


async def test_a_result_the_downloader_never_took_is_resumed_not_paid_again(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    job = _video_job(down)

    def results_fail(request: httpx.Request) -> httpx.Response | None:
        return httpx.Response(503) if request.url.path.endswith("/result") else None

    down.fault = results_fail
    assert await _worker(down, muse, workdir).step() is True
    assert job.state == "running" and job.provider_task_id is not None

    down.fault = None
    down.lease_runs_out(job)
    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "done", job.error
    assert job.output == muse.video
    assert len(muse.videos) == 1


async def test_a_resumed_task_that_failed_upstream_fails_the_job_without_a_new_submit(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 10_000
    job = _video_job(down)
    await _run_until(
        _worker(down, muse, workdir, muse_poll=0.005), lambda: job.provider_task_id is not None
    )

    down.lease_runs_out(job)
    muse.video_outcome = "failed"
    muse.task_error = {"message": "gateway restarted", "code": "interrupted"}
    muse.running_polls = 0
    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert job.provider_task_id in job.error
    assert len(muse.videos) == 1


async def test_a_task_id_the_downloader_could_not_take_is_sent_again_with_the_lease(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 6
    job = _video_job(down)
    refused: list[httpx.Request] = []

    def first_report_fails(request: httpx.Request) -> httpx.Response | None:
        if request.url.path.endswith("/provider-task") and not refused:
            refused.append(request)
            return httpx.Response(503)
        return None

    down.fault = first_report_fails
    worker = _worker(down, muse, workdir, muse_poll=0.02, heartbeat_seconds=0.01)

    assert await worker.step() is True

    assert job.state == "done", job.error
    assert len(refused) == 1
    assert [status for *_, status in down.task_reports] == [200]
    assert job.provider_task_id == next(iter(muse._tasks))
    assert len(muse.videos) == 1


async def test_a_task_report_refused_as_stale_stops_the_poll(down, muse, workdir, tmp_path) -> None:
    # The job was cancelled (or handed to another worker) the moment it was submitted.
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 10_000
    job = _video_job(down)
    original = down.handle

    def cancel_on_report(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/provider-task"):
            down.cancel(job)
        return original(request)

    down.handle = cancel_on_report

    assert await asyncio.wait_for(_worker(down, muse, workdir).step(), 5) is True

    assert job.state == "cancelled"
    assert _video_polls(muse) == 0
    assert down.results == []


async def test_an_unknown_provider_fails_the_job_not_the_worker(down, muse, workdir) -> None:
    job = _image_job(down, provider="veo")
    worker = _worker(down, muse, workdir)

    assert await worker.step() is True
    assert job.state == "failed"
    assert "unknown image provider 'veo'" in job.error
    assert muse.edits == []

    second = _image_job(down)
    assert await worker.step() is True
    assert second.state == "done"


async def test_a_missing_input_fails_the_job(down, muse, workdir) -> None:
    job = down.add_job("image", {"prompt": "START", "inputs": ["gone"]}, ["outfit/p/gone.png"])

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert "input 0" in job.error
    assert muse.edits == []


async def test_an_unreachable_downloader_leaves_the_job_to_its_lease(down, muse, workdir) -> None:
    job = _image_job(down)
    original = down.handle

    def no_inputs(request: httpx.Request) -> httpx.Response:
        if "/inputs/" in request.url.path:
            raise httpx.ConnectError("connection refused", request=request)
        return original(request)

    down.handle = no_inputs

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "running"  # the lease will hand it out again
    assert down.results == []
    assert muse.edits == []
    assert list(workdir.iterdir()) == []


# -- claims that end while the job runs ---------------------------------------------------


async def test_a_stale_claim_drops_the_result_and_the_loop_goes_on(down, muse, workdir) -> None:
    job = _image_job(down)
    original = muse.handle
    first_claim: list[str] = []

    def lease_runs_out(request: httpx.Request) -> httpx.Response:
        first_claim.append(job.claim)
        down.claim_again(job)
        return original(request)

    muse.handle = lease_runs_out
    worker = _worker(down, muse, workdir)

    assert await worker.step() is True

    assert [(s, b["claim"]) for _, s, b in down.results] == [(409, first_claim[0])]
    assert job.output is None and job.state == "running"
    assert list(workdir.iterdir()) == []
    # The loop carries on with the next job.
    second = _image_job(down)
    assert await worker.step() is True
    assert second.state == "done"


async def test_a_job_cancelled_mid_video_stops_polling_the_provider(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.video_outcome = "never"
    job = _video_job(down)
    polls_at_409: list[int] = []

    def cancel_after_first(j: FakeJob) -> None:
        if len(down.heartbeats) == 1:
            down.cancel(j)
        if j.state == "cancelled":
            polls_at_409.append(_video_polls(muse))

    down.on_heartbeat = cancel_after_first
    worker = _worker(down, muse, workdir, muse_poll=0.02, heartbeat_seconds=0.01)

    await asyncio.wait_for(worker.step(), 3)

    assert polls_at_409, "the cancellation was never seen"
    # At most the poll already on its way when the 409 came back.
    assert _video_polls(muse) <= polls_at_409[0] + 1
    assert down.results == []  # nothing posted for a cancelled job
    assert job.state == "cancelled"
    assert list(workdir.iterdir()) == []


async def test_sigterm_mid_job_finishes_and_posts_it_then_stops(down, muse, workdir) -> None:
    first = _image_job(down)
    second = _image_job(down)
    original = muse.handle
    folders: list[list[str]] = []

    async def sigterm_during_edit(request: httpx.Request) -> httpx.Response:
        folders.append([sorted(p.name for p in d.iterdir()) for d in workdir.iterdir()])
        os.kill(os.getpid(), signal.SIGTERM)
        # The edit takes a while upstream; the signal arrives meanwhile.
        await asyncio.sleep(0.05)
        return original(request)

    muse.handle = sigterm_during_edit
    worker = _worker(down, muse, workdir)
    install_signal_handlers(worker.stop)
    try:
        await asyncio.wait_for(worker.run_forever(), 10)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.signal(signal.SIGINT, signal.default_int_handler)

    assert first.state == "done"
    assert second.state == "pending"  # not claimed after the signal
    # The job ran in a temp folder of its own, which is gone now.
    assert folders == [[["input-0", "input-1"]]]
    assert list(workdir.iterdir()) == []


# -- settings ------------------------------------------------------------------------------


COMPOSE = {
    "services": {
        "nest": {
            "environment": {"API_KEY": "k-api", "OUTFIT_DEFAULT_IMAGE_PROVIDER": "muse2api"},
            "ports": [{"target": 3000, "published": "3300", "host_ip": "127.0.0.1"}],
        },
        "muse2api": {
            "environment": {"MUSE2API_API_KEY": "k-muse"},
            "ports": [{"target": 18610, "published": "18611", "host_ip": "127.0.0.1"}],
        },
    }
}


def test_settings_come_from_the_compose_config() -> None:
    env = compose_env(COMPOSE, environ={})
    assert env == {
        "DOWNLOADER_URL": "http://127.0.0.1:3300",
        "API_KEY": "k-api",
        "OUTFIT_DEFAULT_IMAGE_PROVIDER": "muse2api",
        "MUSE2API_API_KEY": "k-muse",
        "MUSE2API_BASE_URL": "http://127.0.0.1:18611",
    }
    check_env(env)


def test_the_process_environment_wins_for_the_gateway() -> None:
    env = compose_env(
        COMPOSE, environ={"MUSE2API_BASE_URL": "http://10.0.0.2:18610", "MUSE2API_API_KEY": "k2"}
    )
    assert env["MUSE2API_BASE_URL"] == "http://10.0.0.2:18610"
    assert env["MUSE2API_API_KEY"] == "k2"


def test_an_empty_muse2api_key_fails_the_start_with_what_to_do() -> None:
    config = {"services": {**COMPOSE["services"], "muse2api": {
        "environment": {"MUSE2API_API_KEY": ""},
        "ports": [{"target": 18610, "published": "18610", "host_ip": "127.0.0.1"}],
    }}}  # fmt: skip
    with pytest.raises(ConfigError, match="MUSE2API_API_KEY is empty: set it in .env"):
        check_env(compose_env(config, environ={}))


def test_a_config_read_without_the_outfit_profile_fails_the_start() -> None:
    config = {"services": {"nest": COMPOSE["services"]["nest"]}}
    with pytest.raises(ConfigError, match="MUSE2API_API_KEY is empty"):
        check_env(compose_env(config, environ={}))
    with pytest.raises(ConfigError, match="no muse2api service"):
        check_env(compose_env(config, environ={"MUSE2API_API_KEY": "k"}))


def test_the_downloader_key_is_required() -> None:
    config = {"services": {**COMPOSE["services"], "nest": {"environment": {"API_KEY": ""}}}}
    with pytest.raises(ConfigError, match="API_KEY"):
        check_env(compose_env(config, environ={}))


async def test_a_result_is_posted_as_multipart_with_strict_meta(down, muse, workdir) -> None:
    """The double refuses what the downloader refuses; a result it accepted carries only
    the four meta keys."""
    _image_job(down)
    await _worker(down, muse, workdir).step()
    ((_, status, body),) = down.results
    assert status == 200 and set(body["meta"]) <= {"width", "height", "duration", "fps"}


def test_control_the_double_refuses_a_meta_key_the_downloader_does_not_know(down) -> None:
    job = _image_job(down)
    down._claim()
    files = {"file": ("o.webp", EDITED, "image/webp")}
    data = {"claim": job.claim, "meta": '{"width": 1, "frame_seconds": 1.0}'}
    request = httpx.Request("POST", "http://d/x", files=files, data=data)
    assert {p.name for p in _multipart(request)} == {"claim", "meta", "file"}
    answer = down._result(job, request)
    assert answer.status_code == 400


# -- the downloader failing the way a real one can -------------------------------------


def _result_posts(down: DownloaderDouble) -> list[httpx.Request]:
    return [r for r in down.requests if r.url.path.endswith("/result")]


async def test_a_refused_output_is_reported_as_the_jobs_error(down, muse, workdir) -> None:
    job = _image_job(down)
    down.fault = lambda r: (
        httpx.Response(413, json={"message": "File too large"})
        if r.url.path.endswith("/result") and r.headers["content-type"].startswith("multipart")
        else None
    )

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert "HTTP 413" in job.error
    assert len(muse.edits) == 1  # not left to the lease and another paid generation


async def test_a_result_answered_5xx_is_sent_again_then_left_to_the_lease(
    down, muse, workdir
) -> None:
    job = _image_job(down)
    down.fault = lambda r: httpx.Response(503) if r.url.path.endswith("/result") else None

    assert await _worker(down, muse, workdir).step() is True

    assert len(_result_posts(down)) == 3
    assert job.state == "running"
    assert list(workdir.iterdir()) == []


async def test_a_result_that_never_reached_the_downloader_is_sent_again(
    down, muse, workdir
) -> None:
    job = _image_job(down)

    def refuse_first(request: httpx.Request) -> None:
        if request.url.path.endswith("/result") and len(_result_posts(down)) == 1:
            raise httpx.ConnectError("connection refused", request=request)

    down.fault = refuse_first

    assert await _worker(down, muse, workdir).step() is True

    assert len(_result_posts(down)) == 2
    assert job.state == "done"
    assert job.output == EDITED  # the file was sent from its start the second time


async def test_a_result_without_an_answer_is_not_sent_twice(down, muse, workdir) -> None:
    job = _image_job(down)

    def time_out(request: httpx.Request) -> None:
        if request.url.path.endswith("/result"):
            raise httpx.ReadTimeout("no answer", request=request)

    down.fault = time_out

    assert await _worker(down, muse, workdir).step() is True

    assert len(_result_posts(down)) == 1
    assert job.state == "running"


async def test_a_job_claimed_again_before_its_inputs_is_left_alone(down, muse, workdir) -> None:
    job = _image_job(down)

    def lease_gone(request: httpx.Request) -> None:
        if "/inputs/" in request.url.path:
            down.claim_again(job)

    down.fault = lease_gone

    assert await _worker(down, muse, workdir).step() is True

    assert _result_posts(down) == []
    assert muse.edits == []


async def test_a_long_rate_limit_fails_the_job_instead_of_holding_the_queue(
    down, muse, workdir
) -> None:
    muse.image_error = (429, "upstream_quota_exhausted", "quota exhausted")
    muse.image_error_headers = {"Retry-After": "86400"}
    job = _image_job(down)

    await asyncio.wait_for(_worker(down, muse, workdir).step(), 5)

    assert job.state == "failed"
    assert "quota" in job.error
    assert len(muse.edits) == 1


async def test_a_short_rate_limit_is_waited_out(down, muse, workdir) -> None:
    original = muse.handle

    def limited_once(request: httpx.Request) -> httpx.Response:
        muse.image_error = (429, "rate_limited", "slow down") if not muse.edits else None
        return original(request)

    muse.handle = limited_once
    muse.image_error_headers = {"Retry-After": "1"}
    job = _image_job(down)

    await asyncio.wait_for(_worker(down, muse, workdir).step(), 5)

    assert job.state == "done", job.error
    assert len(muse.edits) == 2


def test_temp_folders_left_by_a_killed_worker_are_swept(tmp_path: Path) -> None:
    (tmp_path / "outfit-job-abc").mkdir()
    (tmp_path / "outfit-job-abc" / "input-0").write_bytes(b"x")
    (tmp_path / "other").mkdir()
    sweep_temp_folders(tmp_path)
    assert [p.name for p in tmp_path.iterdir()] == ["other"]


SECOND_SIGNAL_SCRIPT = """
import asyncio, sys, time
from localization.outfit.worker import install_signal_handlers

async def main():
    stop = asyncio.Event()
    install_signal_handlers(stop)
    print("ready", flush=True)
    await asyncio.to_thread(time.sleep, 60)  # an ffmpeg step in its thread

asyncio.run(main())
"""


def test_a_second_signal_ends_the_process_without_waiting_for_a_step_thread() -> None:
    import subprocess
    import sys
    import time

    process = subprocess.Popen(
        [sys.executable, "-c", SECOND_SIGNAL_SCRIPT], stdout=subprocess.PIPE, text=True
    )
    try:
        assert process.stdout.readline().strip() == "ready"
        process.send_signal(signal.SIGINT)
        time.sleep(0.3)
        assert process.poll() is None  # the first signal waits for the job in hand
        process.send_signal(signal.SIGINT)
        assert process.wait(timeout=5) == 128 + signal.SIGINT
    finally:
        process.kill()
        process.wait()


# -- the task id report failing the way a real downloader can ---------------------------------


async def test_a_task_report_answered_with_a_missing_route_does_not_drop_the_paid_task(
    down, muse, workdir, tmp_path
) -> None:
    # A downloader that predates the route answers Nest's own 404; the job is not gone.
    muse.video = _video_bytes(tmp_path)
    job = _video_job(down)

    def no_route(request: httpx.Request) -> httpx.Response | None:
        if request.url.path.endswith("/provider-task"):
            body = {"message": f"Cannot POST {request.url.path}", "error": "Not Found"}
            return httpx.Response(404, json=body | {"statusCode": 404})
        return None

    down.fault = no_route
    worker = _worker(down, muse, workdir, muse_poll=0.01, heartbeat_seconds=0.01)

    assert await worker.step() is True

    assert job.state == "done", job.error
    assert len(muse.videos) == 1


async def test_a_task_id_refused_as_malformed_is_not_sent_again_and_again(
    down, muse, workdir, tmp_path
) -> None:
    muse.video = _video_bytes(tmp_path)
    muse.running_polls = 6
    job = _video_job(down)

    def refuse(request: httpx.Request) -> httpx.Response | None:
        if request.url.path.endswith("/provider-task"):
            return httpx.Response(400, json={"message": ["task_id: invalid"]})
        return None

    down.fault = refuse
    worker = _worker(down, muse, workdir, muse_poll=0.02, heartbeat_seconds=0.01)

    assert await worker.step() is True

    assert job.state == "done", job.error
    assert len(down.heartbeats) >= 2
    assert len([r for r in down.requests if r.url.path.endswith("/provider-task")]) == 1


async def test_a_task_id_never_stored_is_remembered_by_the_process_for_the_next_claim(
    down, muse, workdir, tmp_path
) -> None:
    # The downloader is unreachable from just after submit until the result was given up on.
    muse.video = _video_bytes(tmp_path)
    job = _video_job(down)
    blocked = {"/provider-task", "/result", "/heartbeat"}

    def outage(request: httpx.Request) -> httpx.Response | None:
        if any(request.url.path.endswith(p) for p in blocked):
            raise httpx.ConnectError("connection refused", request=request)
        return None

    down.fault = outage
    worker = _worker(down, muse, workdir, heartbeat_seconds=0.01)
    assert await worker.step() is True
    assert job.state == "running" and job.provider_task_id is None

    down.fault = None
    down.lease_runs_out(job)
    assert await worker.step() is True

    assert job.state == "done", job.error
    assert job.output == muse.video
    assert len(muse.videos) == 1
    assert job.provider_task_id == next(iter(muse._tasks))


async def test_an_edit_whose_answer_was_lost_fails_the_job_without_a_second_edit(
    down, muse, workdir
) -> None:
    original = muse.handle

    def lose_edit_answer(request: httpx.Request) -> httpx.Response:
        response = original(request)
        if request.url.path == "/v1/images/edits":
            raise httpx.ReadTimeout("answer lost", request=request)
        return response

    muse.handle = lose_edit_answer
    job = _image_job(down)

    assert await _worker(down, muse, workdir).step() is True

    assert job.state == "failed"
    assert "outcome unknown" in job.error
    assert len(muse.edits) == 1
