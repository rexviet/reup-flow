"""`outfit-worker`: the host process that runs the outfit tool's jobs.

A thin driver with no workflow logic. One job at a time: claim
(`POST /internal/outfit-jobs/claim`, every 5 seconds while there is nothing to do), stream
the job's inputs into a temp folder of its own, run the step function for its kind
(`steps.py`), post the output or a one-line error under the claim it was given, and delete
the temp folder whatever happened. The workflow rules (what a job starts from, what accept
and regenerate do) are the downloader's.

The lease is 30 minutes and is renewed at most once a minute while the job runs, also from
the video provider's progress callback. When the downloader answers 409 or 404 to a renewal
(the job was cancelled, or its lease ran out and it went to another worker), the video poll
stops at its next progress call and the result is dropped.

A provider error is posted as the job's error, and the downloader fails the job; the user
regenerates. A Transient one (a dropped connection, a gateway glitch, a rate limit) is first
tried again here, under the same claim, up to 3 times in all. A Permanent one is never tried
again: a failed or cancelled provider task, a dead muse.ai session, a refused prompt. Once a
paid video task exists (or an edited image was answered) the provider raises nothing
Transient, so no retry here pays for a second generation: a slow video is polled, the same
task, up to its hard cap and then fails with its task id; only the user's Regenerate pays
again. The task id is stored with the downloader right after submit
(`POST /internal/outfit-jobs/<id>/provider-task`), and a job handed out again after its
worker died (or whose result never reached the downloader) comes back with it: the task is
resumed, not submitted again. When the downloader itself cannot be reached the job is
left to its lease and handed out again (at most 3 times in all).

Settings come from `docker compose --profile outfit config`, as for the other host workers:
the downloader's `API_KEY` and its loopback port from `nest`, the providers new projects
use (`OUTFIT_DEFAULT_IMAGE_PROVIDER`, `OUTFIT_DEFAULT_VIDEO_PROVIDER`, default `muse2api`)
from `nest`, and `MUSE2API_API_KEY` from the `muse2api` service with `MUSE2API_BASE_URL` on
its published 127.0.0.1 port. `MUSE2API_BASE_URL` and `MUSE2API_API_KEY` in the process
environment win. No secret is copied into a file, the ecosystem file or pm2's saved state.

On SIGTERM or SIGINT the job in hand is finished and posted, then the process leaves; a
second signal ends it at once and the job's lease runs out. A Transient error after the
first signal is posted as the job's error rather than tried again. Temp folders left by a
process that was killed are removed at the next start.
"""

import asyncio
import contextlib
import fcntl
import json
import logging
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

import httpx
from PIL import Image
from pydantic import SecretStr

from localization.config import ConfigError
from localization.outfit.downloader_client import (
    DownloaderClient,
    DownloaderError,
    InputMissing,
    JobGone,
    TaskIdRefused,
)
from localization.outfit.providers import ImageProvider, InputImage, RateLimited, VideoProvider
from localization.outfit.registry import build_image_provider, build_video_provider
from localization.outfit.settings import OutfitSettings
from localization.outfit.steps import Clip, run_concat, run_frame, run_image, run_video
from localization.providers.errors import ProviderError, TransientProviderError

log = logging.getLogger("outfit-worker")

# <repo>/services/localization/src/localization/outfit/worker.py -> <repo>
REPO_ROOT = Path(__file__).resolve().parents[5]
# In the venv every run of the worker uses (gitignored), not under $TMPDIR: a pm2 daemon
# started by launchd and a shell see different temp folders, so a lock there would not see
# the other.
LOCK_PATH = REPO_ROOT / "services/localization/.venv/outfit-worker.lock"

POLL_SECONDS = 5.0
HEARTBEAT_SECONDS = 60.0
TRANSIENT_ATTEMPTS = 3
TRANSIENT_PAUSE_SECONDS = 30.0
# The longest a rate limit is waited out here. The single worker holds the queue while it
# waits (and keeps the lease), so a longer limit fails the job with the provider's message.
MAX_RETRY_PAUSE_SECONDS = 120.0
TEMP_PREFIX = "outfit-job-"
# The downloader keeps up to 2000 characters; a provider's message fits in far less.
MAX_ERROR_CHARS = 1000
# An image job carries no size; this is the project's video size, which muse.ai returns.
IMAGE_SIZE = "720x1280"
DEFAULT_PROVIDER = "muse2api"
MUSE2API_PORT = 18610
EXTENSIONS = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4"}


class BadJob(RuntimeError):
    """The job's input does not have the shape its kind needs. Retrying cannot help."""


# Settings.


def _published(service: dict, target: int) -> str | None:
    for p in service.get("ports") or []:
        if (
            int(p.get("target", 0)) == target
            and p.get("published")
            and p.get("host_ip") in (None, "", "127.0.0.1")
        ):
            return str(p["published"])
    return None


def compose_env(config: dict, environ: Mapping[str, str] | None = None) -> dict[str, str]:
    """The worker's settings from a parsed `docker compose --profile outfit config`.
    `MUSE2API_BASE_URL` and `MUSE2API_API_KEY` in `environ` win over the compose file."""
    environ = os.environ if environ is None else environ
    services = config.get("services", {})
    nest_service = services.get("nest", {})
    nest = nest_service.get("environment")
    if not nest:
        raise ConfigError("docker compose config has no nest environment")
    env = {"DOWNLOADER_URL": f"http://127.0.0.1:{_published(nest_service, 3000) or 3300}"}
    for key in ("API_KEY", "OUTFIT_DEFAULT_IMAGE_PROVIDER", "OUTFIT_DEFAULT_VIDEO_PROVIDER"):
        value = str(nest.get(key) or "").strip()
        if value:
            env[key] = value
    muse = services.get("muse2api")
    if muse:
        key = str((muse.get("environment") or {}).get("MUSE2API_API_KEY") or "").strip()
        if key:
            env["MUSE2API_API_KEY"] = key
        port = _published(muse, MUSE2API_PORT)
        if port:
            env["MUSE2API_BASE_URL"] = f"http://127.0.0.1:{port}"
    for key in ("MUSE2API_BASE_URL", "MUSE2API_API_KEY"):
        value = environ.get(key, "").strip()
        if value:
            env[key] = value
    return env


def read_compose() -> dict:
    done = subprocess.run(
        ["docker", "compose", "--profile", "outfit", "config", "--format", "json"],
        cwd=REPO_ROOT,
        capture_output=True,
        check=False,
        text=True,
    )
    if done.returncode != 0:
        # Its stderr is not echoed: it can quote the dotenv file.
        raise ConfigError(
            f"docker compose config failed (exit {done.returncode}); is COMPOSE_FILE right?"
        )
    try:
        return json.loads(done.stdout)
    except ValueError:
        raise ConfigError("docker compose config did not print JSON") from None


def check_env(env: Mapping[str, str]) -> None:
    """Fails at start, with what to fix, rather than on the first job."""
    if not env.get("API_KEY"):
        raise ConfigError("the downloader's API_KEY is not set in docker compose config")
    providers = {
        env.get("OUTFIT_DEFAULT_IMAGE_PROVIDER", DEFAULT_PROVIDER).lower(),
        env.get("OUTFIT_DEFAULT_VIDEO_PROVIDER", DEFAULT_PROVIDER).lower(),
    }
    if DEFAULT_PROVIDER in providers:
        if not env.get("MUSE2API_API_KEY"):
            raise ConfigError(
                "MUSE2API_API_KEY is empty: set it in .env (the key muse2api runs with) and "
                "restart muse2api"
            )
        if not env.get("MUSE2API_BASE_URL"):
            raise ConfigError(
                f"docker compose --profile outfit config has no muse2api service publishing "
                f"{MUSE2API_PORT} on 127.0.0.1 (or set MUSE2API_BASE_URL)"
            )


def outfit_settings(env: Mapping[str, str]) -> OutfitSettings:
    """The providers' settings: the gateway from `env`, the tuning (`MUSE2API_*_SECONDS`)
    from the process environment."""
    key = env.get("MUSE2API_API_KEY")
    return OutfitSettings(
        muse2api_base_url=env.get("MUSE2API_BASE_URL"),
        muse2api_api_key=SecretStr(key) if key else None,
    )


def single_instance(path: Path = LOCK_PATH) -> IO[str]:
    """An exclusive lock held for the life of the process: a second worker (a stray manual
    run next to pm2's) stops at start instead of sending a second paid generation."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a")  # noqa: SIM115 - held open until the process exits
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise ConfigError(f"another outfit-worker is already running (lock {path})") from None
    return handle


# Providers.


class Providers:
    """The providers jobs name (`job.provider`, the project's choice), built on first use
    and kept. An unknown name fails that job, not the worker."""

    def __init__(
        self,
        settings: OutfitSettings,
        http: httpx.AsyncClient | None = None,
        image_factory: Callable[..., ImageProvider] = build_image_provider,
        video_factory: Callable[..., VideoProvider] = build_video_provider,
    ):
        self.settings = settings
        self.http = http
        self._factories = {"image": image_factory, "video": video_factory}
        self._built: dict[tuple[str, str], Any] = {}

    def get(self, kind: str, name: Any) -> Any:
        if not isinstance(name, str) or not name.strip():
            raise BadJob(f"the {kind} job names no provider")
        key = (kind, name.strip().lower())
        if key not in self._built:
            self._built[key] = self._factories[kind](name, self.settings, self.http)
        return self._built[key]


# One job.


@dataclass(frozen=True)
class Output:
    path: Path
    mime: str
    meta: dict


@dataclass(frozen=True)
class Failure:
    error: str


def describe(exc: BaseException) -> str:
    """The error posted for the job. Our own errors and the providers' carry a reason
    written for the UI (the providers' are already one line, without the key); any other
    error's text may hold a URL or a reply, so only its type."""
    if isinstance(exc, (ProviderError, ConfigError, BadJob, InputMissing)):
        text = " ".join(str(exc).split())
    else:
        text = f"unexpected {type(exc).__name__} in the outfit worker"
    return text[:MAX_ERROR_CHARS] or type(exc).__name__


class Lease:
    """Renews the job's lease at most once per `interval`. Once the downloader says the
    claim is gone, `gone` stays true and `on_progress` raises `JobGone`, which stops a
    provider's poll. Also stores a paid task's id with the downloader (`on_submitted`); one
    the downloader could not take is sent again with every renewal until it is."""

    def __init__(self, api: DownloaderClient, job_id: str, claim: str, interval: float):
        self.api, self.job_id, self.claim, self.interval = api, job_id, claim, interval
        self.gone = False
        self.unsent_task: str | None = None
        self._loop = asyncio.get_running_loop()
        self._last = self._loop.time()
        self._lock = asyncio.Lock()

    async def on_submitted(self, task_id: str) -> None:
        log.info("job %s: provider task %s", self.job_id, task_id)
        async with self._lock:
            self.unsent_task = task_id
            await self._send_task()
        if self.gone:
            raise JobGone("the job was cancelled or claimed again")

    async def _send_task(self) -> None:
        """Under the lock."""
        if self.unsent_task is None or self.gone:
            return
        try:
            await self.api.record_task(self.job_id, self.claim, self.unsent_task)
            self.unsent_task = None
        except JobGone as exc:
            self.gone = True
            log.warning("job %s: no longer ours (%s); its result will be dropped", self.job_id, exc)
        except TaskIdRefused as exc:
            log.error(
                "job %s: %s; a reclaim of this job would pay for a new task", self.job_id, exc
            )
            self.unsent_task = None
        except DownloaderError as exc:
            # Sent again with the next renewal. Until it is stored, a job handed out again
            # after this worker died would pay for a new task.
            log.warning("job %s: %s; sent again with the lease", self.job_id, exc)

    async def flush_task(self) -> None:
        """One more try at a task id not stored yet, before the job is given up."""
        async with self._lock:
            await self._send_task()

    async def renew_if_due(self) -> None:
        async with self._lock:
            if self.gone or self._loop.time() - self._last < self.interval:
                return
            self._last = self._loop.time()
            await self._send_task()
            if self.gone:
                return
            try:
                await self.api.heartbeat(self.job_id, self.claim)
            except JobGone as exc:
                self.gone = True
                log.warning(
                    "job %s: no longer ours (%s); its result will be dropped", self.job_id, exc
                )
            except DownloaderError as exc:
                # The lease still has most of its 30 minutes; the next renewal may get through.
                log.warning("job %s: lease not renewed: %s", self.job_id, exc)

    async def on_progress(self, fraction: float) -> None:
        await self.renew_if_due()
        if self.gone:
            raise JobGone("the job was cancelled or claimed again")

    async def keep(self) -> None:
        while True:
            await asyncio.sleep(self.interval)
            await self.renew_if_due()


def _need(value: Any, kind: type, what: str) -> Any:
    if isinstance(value, bool) or not isinstance(value, kind):
        raise BadJob(f"the job's input has no usable {what}")
    return value


def _seconds(value: Any, what: str) -> float:
    number = float(_need(value, (int, float), what))
    if not math.isfinite(number) or number < 0:
        raise BadJob(f"the job's input has no usable {what}")
    return number


def _meta(**values: Any) -> dict:
    """The result meta the downloader accepts: positive finite numbers, unknowns left out."""
    meta: dict = {}
    for key, value in values.items():
        if value is None or not math.isfinite(value) or value <= 0:
            continue
        meta[key] = int(value) if key in ("width", "height") else float(value)
    return meta


class OutfitWorker:
    def __init__(
        self,
        api: DownloaderClient,
        providers: Providers,
        stop: asyncio.Event | None = None,
        *,
        workdir: Path | None = None,
        poll_seconds: float = POLL_SECONDS,
        heartbeat_seconds: float = HEARTBEAT_SECONDS,
        transient_attempts: int = TRANSIENT_ATTEMPTS,
        transient_pause: float = TRANSIENT_PAUSE_SECONDS,
        max_retry_pause: float = MAX_RETRY_PAUSE_SECONDS,
    ):
        self.api = api
        self.providers = providers
        self.stop = stop or asyncio.Event()
        self.workdir = workdir
        self.poll_seconds = poll_seconds
        self.heartbeat_seconds = heartbeat_seconds
        self.transient_attempts = transient_attempts
        self.transient_pause = transient_pause
        self.max_retry_pause = max_retry_pause
        self._claim_error: str | None = None
        # Paid task ids the downloader never stored, by job id. The single-instance lock
        # makes this process the only one to claim the job again, so it resumes from here.
        self._unsent_tasks: dict[str, str] = {}

    async def run_forever(self) -> None:
        while not self.stop.is_set():
            if not await self.step() and not self.stop.is_set():
                await self._wait_or_stop(self.poll_seconds)
        log.info("stopped")

    async def step(self) -> bool:
        """One claim; True when a job was handled."""
        try:
            job = await self.api.claim()
        except DownloaderError as exc:
            if str(exc) != self._claim_error:
                log.warning("%s", exc)
                self._claim_error = str(exc)
            return False
        if self._claim_error is not None:
            log.info("claim works again")
            self._claim_error = None
        if job is None:
            return False
        await self.handle(job)
        return True

    async def handle(self, job: dict) -> None:
        job_id, claim = job["id"], job["claim"]
        log.info("job %s: %s started (attempt %s)", job_id, job.get("kind"), job.get("attempts"))
        folder = Path(tempfile.mkdtemp(prefix=TEMP_PREFIX, dir=self.workdir))
        lease = Lease(self.api, job_id, claim, self.heartbeat_seconds)
        renewing = asyncio.create_task(lease.keep())
        try:
            outcome = await self._outcome(job, folder, lease)
            if lease.unsent_task is not None:
                await lease.flush_task()
            if outcome is None:
                return
            if lease.gone:
                log.warning("job %s: cancelled or claimed again; result dropped", job_id)
                return
            try:
                await self._deliver(job_id, claim, outcome)
            except Exception as exc:  # noqa: BLE001 - an undelivered job waits for its lease
                log.warning("job %s: result not delivered: %s", job_id, type(exc).__name__)
        finally:
            renewing.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await renewing
            if lease.unsent_task is not None:
                self._unsent_tasks[job_id] = lease.unsent_task
            else:
                self._unsent_tasks.pop(job_id, None)
            shutil.rmtree(folder, ignore_errors=True)

    async def _outcome(self, job: dict, folder: Path, lease: Lease) -> Output | Failure | None:
        """The output, the error to post, or None when the job is left alone (no longer
        ours, or the downloader cannot be reached: the lease hands it out again)."""
        job_id = job["id"]
        try:
            inputs = await self._inputs(job, folder)
        except JobGone as exc:
            log.warning("job %s: no longer ours (%s)", job_id, exc)
            return None
        except DownloaderError as exc:
            log.warning("job %s: %s; left to its lease", job_id, exc)
            return None
        except InputMissing as exc:
            return Failure(describe(exc))
        except Exception as exc:  # noqa: BLE001 - e.g. a full disk: the lease hands it out again
            log.warning(
                "job %s: inputs not fetched (%s); left to its lease", job_id, type(exc).__name__
            )
            return None
        for attempt in range(1, self.transient_attempts + 1):
            try:
                return await self._run(job, inputs, folder, lease)
            except JobGone:
                log.warning("job %s: cancelled or claimed again; stopped", job_id)
                return None
            except TransientProviderError as exc:
                if lease.gone:
                    return None
                if attempt == self.transient_attempts or self.stop.is_set():
                    return Failure(describe(exc))
                pause = (
                    exc.retry_after_seconds
                    if isinstance(exc, RateLimited)
                    else self.transient_pause
                )
                if pause > self.max_retry_pause:
                    return Failure(describe(exc))
                log.warning(
                    "job %s: %s; trying again in %.0f s (%d of %d)",
                    job_id,
                    describe(exc),
                    pause,
                    attempt + 1,
                    self.transient_attempts,
                )
                if await self._wait_or_stop(pause):
                    return Failure(describe(exc))
                if lease.gone:
                    return None
            except Exception as exc:  # noqa: BLE001 - every other failure is the job's error
                if not isinstance(exc, (ProviderError, BadJob, ConfigError)):
                    log.exception("job %s: unexpected failure", job_id)
                return Failure(describe(exc))
        raise AssertionError("unreachable")

    async def _inputs(self, job: dict, folder: Path) -> list[tuple[Path, str]]:
        inputs = []
        for index in range(job["input_count"]):
            path = folder / f"input-{index}"
            mime = await self.api.input(job["id"], job["claim"], index, path)
            inputs.append((path, mime.split(";")[0].strip()))
        return inputs

    async def _run(
        self, job: dict, inputs: list[tuple[Path, str]], folder: Path, lease: Lease
    ) -> Output:
        kind, spec = job.get("kind"), job["input"]
        if kind == "image":
            provider = self.providers.get("image", job.get("provider"))
            if not inputs:
                raise BadJob("the image job has no input images")
            images = [InputImage(path.read_bytes(), mime) for path, mime in inputs]
            size = spec.get("size") or IMAGE_SIZE
            media = await run_image(
                provider, images, _need(spec.get("prompt"), str, "prompt"), _need(size, str, "size")
            )
            return self._write(
                folder, media.data, media.mime, _meta(width=media.width, height=media.height)
            )
        if kind == "video":
            provider = self.providers.get("video", job.get("provider"))
            if len(inputs) != 1:
                raise BadJob("a video job starts from exactly one image")
            path, mime = inputs[0]
            task_id = job.get("provider_task_id")
            if task_id is None and job["id"] in self._unsent_tasks:
                # Submitted by this process under an earlier claim; store it under this one.
                task_id = self._unsent_tasks[job["id"]]
                await lease.on_submitted(task_id)
            if task_id is not None:
                log.info(
                    "job %s: resuming provider task %s; not submitted again", job["id"], task_id
                )
            media = await run_video(
                provider,
                InputImage(path.read_bytes(), mime),
                _need(spec.get("prompt"), str, "prompt"),
                _need(spec.get("seconds"), int, "seconds"),
                _need(spec.get("size"), str, "size"),
                on_progress=lease.on_progress,
                task_id=task_id,
                on_submitted=lease.on_submitted,
            )
            meta = _meta(
                width=media.width, height=media.height, duration=media.duration, fps=media.fps
            )
            return self._write(folder, media.data, "video/mp4", meta)
        if kind == "frame":
            if len(inputs) != 1:
                raise BadJob("a frame job reads exactly one video")
            out = folder / "frame.png"
            # The user's cut time, the same value the concat gets for this clip.
            await asyncio.to_thread(
                run_frame, inputs[0][0], _seconds(spec.get("seconds"), "seconds"), out
            )
            with Image.open(out) as image:
                meta = _meta(width=image.width, height=image.height)
            return Output(out, "image/png", meta)
        if kind == "concat":
            clips_spec = _need(spec.get("clips"), list, "clips")
            if not clips_spec or len(clips_spec) != len(inputs):
                raise BadJob("the concat job's clips do not match its inputs")
            clips = []
            for (path, _), clip in zip(inputs, clips_spec, strict=True):
                cut = _need(clip, dict, "clip").get("cut_seconds")
                clips.append(Clip(path, None if cut is None else _seconds(cut, "cut_seconds")))
            out = folder / "concat.mp4"
            info = await asyncio.to_thread(
                run_concat, clips, _need(spec.get("transition"), str, "transition"), out
            )
            meta = _meta(width=info.width, height=info.height, duration=info.duration, fps=info.fps)
            return Output(out, "video/mp4", meta)
        raise BadJob(f"unknown job kind {str(kind)[:40]!r}")

    @staticmethod
    def _write(folder: Path, data: bytes, mime: str, meta: dict) -> Output:
        path = folder / f"output{EXTENSIONS.get(mime, '.bin')}"
        path.write_bytes(data)
        return Output(path, mime, meta)

    async def _deliver(self, job_id: str, claim: str, outcome: Output | Failure) -> None:
        if isinstance(outcome, Output):
            response = await self.api.result(
                job_id, claim, outcome.path, outcome.mime, outcome.meta
            )
        else:
            log.warning("job %s: failed: %s", job_id, outcome.error)
            response = await self.api.fail(job_id, claim, outcome.error)
        if response is None:
            log.warning("job %s: result not delivered; the lease will run out", job_id)
            return
        status = response.status_code
        if status == 200:
            state = _state(response)
            if state == "cancelled":
                log.info("job %s: cancelled while it ran; result dropped", job_id)
            else:
                log.info("job %s: %s", job_id, state)
        elif status in (404, 409):
            log.warning("job %s: claim not current (cancelled, deleted or claimed again)", job_id)
        elif status in (400, 413) and isinstance(outcome, Output):
            # The output itself is refused: sending it again cannot help, so end the job now
            # instead of leaving it to the lease and another paid generation.
            log.warning("job %s: result refused (HTTP %s): %s", job_id, status, response.text[:300])
            await self._deliver(
                job_id,
                claim,
                Failure(f"the downloader refused the worker's result (HTTP {status})"),
            )
        else:
            log.warning("job %s: result answered HTTP %s; the lease will run out", job_id, status)

    async def _wait_or_stop(self, seconds: float) -> bool:
        """Waits `seconds`; True when a stop was asked meanwhile."""
        try:
            await asyncio.wait_for(self.stop.wait(), seconds)
            return True
        except TimeoutError:
            return False


def _state(response: httpx.Response) -> str:
    try:
        return str(response.json().get("state"))
    except (ValueError, AttributeError):
        return "answered"


# The process.


def install_signal_handlers(stop: asyncio.Event) -> None:
    """The first SIGTERM or SIGINT finishes the job in hand; the second ends the process
    at once, without waiting for an ffmpeg thread (the job's lease then runs out)."""
    loop = asyncio.get_running_loop()

    def handle(signum: int) -> None:
        log.info("%s: finishing the job in hand, then stopping", signal.Signals(signum).name)
        stop.set()
        for s in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(s, leave, s)

    def leave(signum: int) -> None:
        log.warning(
            "%s again: leaving now; the job's lease will run out", signal.Signals(signum).name
        )
        logging.shutdown()
        os._exit(128 + signum)

    for s in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(s, handle, s)


def sweep_temp_folders(workdir: Path | None = None) -> None:
    """Removes the temp folders of jobs a killed worker left behind. The single-instance
    lock is held, so no other worker owns them."""
    root = Path(workdir or tempfile.gettempdir())
    for folder in root.glob(f"{TEMP_PREFIX}*"):
        if folder.is_dir():
            shutil.rmtree(folder, ignore_errors=True)


async def serve(env: Mapping[str, str]) -> None:
    stop = asyncio.Event()
    install_signal_handlers(stop)
    async with (
        httpx.AsyncClient(base_url=env["DOWNLOADER_URL"]) as downloader,
        httpx.AsyncClient() as provider_http,
    ):
        providers = Providers(outfit_settings(env), provider_http)
        # The providers new projects use must build now, so a bad setting fails the start.
        providers.get("image", env.get("OUTFIT_DEFAULT_IMAGE_PROVIDER", DEFAULT_PROVIDER))
        providers.get("video", env.get("OUTFIT_DEFAULT_VIDEO_PROVIDER", DEFAULT_PROVIDER))
        worker = OutfitWorker(DownloaderClient(downloader, env["API_KEY"]), providers, stop)
        log.info("polling %s every %.0f s", env["DOWNLOADER_URL"], POLL_SECONDS)
        await worker.run_forever()


def main() -> int:
    logging.basicConfig(
        stream=sys.stdout, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s"
    )
    # httpx logs every request URL at INFO.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        lock = single_instance()
        sweep_temp_folders()
        env = compose_env(read_compose())
        check_env(env)
        asyncio.run(serve(env))
    except ConfigError as exc:
        log.error("%s", exc)
        return 1
    lock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
