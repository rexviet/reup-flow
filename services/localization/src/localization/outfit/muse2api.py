"""muse2api: an OpenAI-compatible gateway to muse.ai, run in the stack as `src/muse2api`.

Its contract, read from its source (commit efc06dd):
- `POST /v1/images/edits`, multipart: `image[]` files in order (at most 4), `prompt`,
  `size`, `n`, `response_format` (`url` or `b64_json`). Answered synchronously with
  `{data: [{b64_json | url}]}`.
- `POST /v1/videos`, JSON `{prompt, image: <data URI>, size, duration}`. Answers a task
  `{id, status, progress, result, error}`; `GET /v1/videos/{id}` answers the same view.
  Status is `queued`, `running`, `succeeded`, `failed` or `cancelled`; `result` is
  `{url, mime, width, height}` once it succeeded, `error` is `{message, code}`.
- `GET /v1/media/{name}` serves a result. The URL in an answer is built on the gateway's
  own public base (which may be a public tunnel host), so only its path is used: the file
  is fetched from the configured base URL, and the key never goes to another host.
- An error is the OpenAI body `{error: {message, type, code}}`. The code says more than
  the status: a dead muse.ai session is a 502 `upstream_auth_failed`, the same status as a
  glitch worth retrying.

This does not reuse `OpenAICompatClient`: that client raises from the status alone and
drops the body, and the code in the body is what tells those failures apart.
"""

import asyncio
import base64
import logging
import re
from collections.abc import Sequence
from typing import Any
from urllib.parse import urlsplit

import httpx

from localization.config import ConfigError
from localization.observability.provider_spans import OUTCOME, STATUS, provider_span
from localization.outfit.providers import (
    GeneratedMedia,
    InputImage,
    OnProgress,
    OnSubmitted,
    RateLimited,
)
from localization.outfit.settings import OutfitSettings
from localization.providers.base import auth_headers
from localization.providers.errors import (
    PermanentProviderError,
    ProviderError,
    TransientProviderError,
    UnusableAnswer,
)

log = logging.getLogger(__name__)

NAME = "muse2api"
MAX_MESSAGE_CHARS = 500

RUNNING = frozenset({"queued", "running", "in_progress", "pending"})
SUCCEEDED = frozenset({"succeeded", "completed"})
FAILED = frozenset({"failed", "cancelled"})

# muse2api error codes (its `errors.py`), by what a retry can do about them.
AUTH_CODES = {
    "invalid_api_key": "check MUSE2API_API_KEY",
    "forbidden": "check MUSE2API_API_KEY",
    "upstream_auth_failed": "the muse.ai session is no longer valid: import fresh cookies",
}
RATE_LIMIT_CODES = frozenset({"rate_limited", "upstream_quota_exhausted"})
TRANSIENT_CODES = frozenset(
    {"upstream_timeout", "upstream_glitch", "no_account_available", "interrupted"}
)
PERMANENT_CODES = frozenset(
    {"upstream_refused", "insufficient_balance", "invalid_request", "not_found", "not_implemented"}
)

# Submitting a task and polling it are quick on the gateway; a request that hangs longer
# must not hold up heartbeats or outlive the overall deadline.
SUBMIT_TIMEOUT_SECONDS = 60.0
POLL_TIMEOUT_SECONDS = 30.0
# At least this long for the final download, even when the deadline is nearly up.
MIN_DOWNLOAD_SECONDS = 60.0

# A provider task id the downloader stores (its `PROVIDER_TASK_ID_PATTERN`) and the poll URL
# carries.
TASK_ID = re.compile(r"[A-Za-z0-9._:-]{1,200}")

# The path ends with the media name; any prefix in front of it is the gateway's own.
_MEDIA_PATH = re.compile(r"(?:/.*)?(/v1/media/[A-Za-z0-9][A-Za-z0-9._-]*)")


def sniff_image_mime(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


class Muse2ApiProvider:
    """Both an `ImageProvider` and a `VideoProvider`."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        request_timeout_seconds: float = 600.0,
        video_timeout_seconds: float = 20 * 60.0,
        video_max_wait_seconds: float = 60 * 60.0,
        image_download_seconds: float = 5 * 60.0,
        poll_seconds: float = 5.0,
        rate_limit_backoff_seconds: float = 15 * 60.0,
        http: httpx.AsyncClient | None = None,
    ) -> None:
        if not api_key:
            raise ValueError("muse2api needs an API key")
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._headers = auth_headers(api_key)
        self._timeout = request_timeout_seconds
        self._video_timeout = video_timeout_seconds
        self._video_max_wait = video_max_wait_seconds
        self._image_download = image_download_seconds
        self._poll = poll_seconds
        self._backoff = rate_limit_backoff_seconds
        self._http = http or httpx.AsyncClient()

    @classmethod
    def from_settings(
        cls, settings: OutfitSettings, http: httpx.AsyncClient | None = None
    ) -> "Muse2ApiProvider":
        base = (settings.muse2api_base_url or "").strip()
        key = settings.muse2api_api_key.get_secret_value() if settings.muse2api_api_key else ""
        if not base or not key:
            raise ConfigError("the muse2api provider needs MUSE2API_BASE_URL and MUSE2API_API_KEY")
        if urlsplit(base).scheme not in ("http", "https"):
            raise ConfigError("MUSE2API_BASE_URL must be an http(s) URL")
        return cls(
            base,
            key,
            request_timeout_seconds=settings.muse2api_request_timeout_seconds,
            video_timeout_seconds=settings.muse2api_video_timeout_seconds,
            video_max_wait_seconds=settings.muse2api_video_max_wait_seconds,
            image_download_seconds=settings.muse2api_image_download_seconds,
            poll_seconds=settings.muse2api_poll_seconds,
            rate_limit_backoff_seconds=settings.muse2api_rate_limit_backoff_seconds,
            http=http,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    # -- image -------------------------------------------------------------------------

    async def edit(self, images: Sequence[InputImage], prompt: str, *, size: str) -> GeneratedMedia:
        if not images:
            raise PermanentProviderError(f"{NAME}: an image edit needs at least one image")
        files = [
            ("image[]", (f"image-{i + 1}", image.data, image.mime))
            for i, image in enumerate(images)
        ]
        form = {"prompt": prompt, "n": "1", "size": size, "response_format": "b64_json"}
        response = await self._send(
            "image",
            "POST",
            "/v1/images/edits",
            units=len(images),
            paid=True,
            data=form,
            files=files,
        )
        item = self._first_image(self._json(response))
        if isinstance(item.get("b64_json"), str):
            try:
                data = base64.b64decode(item["b64_json"], validate=True)
            except ValueError:
                raise UnusableAnswer(f"{NAME}: the image is not valid base64") from None
        elif isinstance(item.get("url"), str):
            # The gateway may ignore `response_format` and answer a URL. The edit is paid for
            # by now: the same URL is fetched again (free) for a while, but a download that
            # keeps failing must not let the caller edit (and pay) again.
            deadline = asyncio.get_running_loop().time() + self._image_download
            try:
                data = (await self._download_until(item["url"], deadline)).content
            except TransientProviderError as exc:
                raise PermanentProviderError(
                    f"{exc} (fetching the edited image; not edited again: press Regenerate)"
                ) from None
        else:
            raise UnusableAnswer(f"{NAME}: the image answer has neither b64_json nor url")
        if not data:
            raise UnusableAnswer(f"{NAME}: the image is empty")
        return GeneratedMedia(data=data, mime=sniff_image_mime(data))

    @staticmethod
    def _first_image(body: Any) -> dict:
        data = body.get("data") if isinstance(body, dict) else None
        if not isinstance(data, list) or not data or not isinstance(data[0], dict):
            raise UnusableAnswer(f"{NAME}: the image answer has no image")
        return data[0]

    # -- video -------------------------------------------------------------------------

    async def from_first_frame(
        self,
        frame: InputImage,
        prompt: str,
        *,
        seconds: int,
        size: str,
        on_progress: OnProgress | None = None,
        on_submitted: OnSubmitted | None = None,
    ) -> GeneratedMedia:
        """Submits the task, reports its id (`on_submitted`), polls it until it ends, then
        downloads the video.

        Once the task exists it is paid for, so nothing raised after that is retryable: a
        caller's retry would submit (and pay for) a second task, and only the user's
        Regenerate may. A task not ready by the video timeout is still polled, the same task
        id, until the hard cap (`video_max_wait_seconds`), and then fails with its id. A
        submit that fails before a task id exists stays retryable; one that times out may
        have created a task anyway (the gateway has no idempotency key)."""
        started = asyncio.get_running_loop().time()
        data_uri = f"data:{frame.mime};base64,{base64.b64encode(frame.data).decode()}"
        body = {"prompt": prompt, "image": data_uri, "size": size, "duration": seconds}
        submitted = await self._send(
            "video",
            "POST",
            "/v1/videos",
            units=seconds,
            paid=True,
            json=body,
            timeout=SUBMIT_TIMEOUT_SECONDS,
        )
        task = self._json(submitted)
        task_id = task.get("id") if isinstance(task, dict) else None
        if not isinstance(task_id, str) or not task_id:
            raise UnusableAnswer(f"{NAME}: the video answer has no task id")
        if not TASK_ID.fullmatch(task_id):
            # It could be neither stored with the downloader (so a reclaim could not resume
            # it) nor put safely into the poll URL. The task is paid for: fail, never resubmit.
            raise UnusableAnswer(
                f"{NAME}: the video task id {task_id[:60]!r} is not usable; "
                "not submitted again: press Regenerate"
            )
        if on_submitted is not None:
            await on_submitted(task_id)
        return await self._paid_task(task_id, task, started, on_progress)

    async def resume(
        self, task_id: str, *, on_progress: OnProgress | None = None
    ) -> GeneratedMedia:
        """Polls a task an earlier attempt submitted, from its current state, and downloads
        its video. Submits nothing; every failure is Permanent and names the task id."""
        started = asyncio.get_running_loop().time()
        return await self._paid_task(task_id, None, started, on_progress)

    async def _paid_task(
        self, task_id: str, task: Any, started: float, on_progress: OnProgress | None
    ) -> GeneratedMedia:
        try:
            return await self._wait_for_video(task, task_id, started, on_progress)
        except TransientProviderError as exc:
            raise PermanentProviderError(
                f"{exc} (video task {task_id}; not submitted again: press Regenerate)"
            ) from None
        except PermanentProviderError as exc:
            if task_id in str(exc):
                raise
            raise type(exc)(f"{exc} (video task {task_id})") from None

    async def _wait_for_video(
        self, task: Any, task_id: str, started: float, on_progress: OnProgress | None
    ) -> GeneratedMedia:
        """`task` is the submit's answer, or None to poll the task first (a resume)."""
        loop = asyncio.get_running_loop()
        overdue: float | None = started + self._video_timeout
        deadline = started + self._video_max_wait
        while True:
            if task is not None:
                status = task.get("status") if isinstance(task, dict) else None
                if status in SUCCEEDED:
                    return await self._video_result(task, deadline)
                if status in FAILED:
                    raise self._task_error(task)
                if status not in RUNNING:
                    raise UnusableAnswer(f"{NAME}: unknown task status {str(status)[:40]!r}")
                if on_progress is not None:
                    await on_progress(_fraction(task.get("progress")))
                if loop.time() + self._poll > deadline:
                    raise PermanentProviderError(
                        f"{NAME}: video task {task_id} was not ready after "
                        f"{loop.time() - started:.0f} s; not submitted again: press Regenerate"
                    )
                if overdue is not None and loop.time() >= overdue:
                    log.warning(
                        "%s: video task %s not ready after %.0f s; still polling it",
                        NAME,
                        task_id,
                        self._video_timeout,
                    )
                    overdue = None
                await asyncio.sleep(self._poll)
            elif loop.time() > deadline:
                raise PermanentProviderError(
                    f"{NAME}: video task {task_id} could not be polled for "
                    f"{loop.time() - started:.0f} s; not submitted again: press Regenerate"
                )
            try:
                remaining = max(1.0, deadline - loop.time())
                polled = await self._send(
                    "video",
                    "GET",
                    f"/v1/videos/{task_id}",
                    timeout=min(POLL_TIMEOUT_SECONDS, remaining),
                )
                task = self._json(polled)
            except TransientProviderError:
                # A blip while polling does not lose a generation that is already paid for:
                # keep polling until the deadline.
                if task is None:
                    # A resume that has not reached the gateway yet: still let the caller
                    # renew its lease and see a cancel.
                    if on_progress is not None:
                        await on_progress(0.0)
                    await asyncio.sleep(self._poll)
                continue

    async def _video_result(self, task: dict, deadline: float) -> GeneratedMedia:
        result = task.get("result")
        url = result.get("url") if isinstance(result, dict) else None
        if not isinstance(url, str) or not url:
            raise PermanentProviderError(f"{NAME}: the finished video task has no result url")
        # The video is paid for and kept on the gateway: fetched again until the deadline
        # rather than let the job submit (and pay for) a new one.
        response = await self._download_until(url, deadline)
        if not response.content:
            raise UnusableAnswer(f"{NAME}: the video is empty")
        mime = result.get("mime") or response.headers.get("content-type", "video/mp4")
        return GeneratedMedia(
            data=response.content,
            mime=str(mime).split(";")[0],
            width=_int_or_none(result.get("width")),
            height=_int_or_none(result.get("height")),
        )

    def _task_error(self, task: dict) -> ProviderError:
        error = task.get("error") if isinstance(task.get("error"), dict) else {}
        code = error.get("code") if isinstance(error.get("code"), str) else None
        message = self._clean(error.get("message"))
        if task.get("status") == "cancelled":
            return PermanentProviderError(f"{NAME}: the video task was cancelled")
        label = f"{NAME}: the video task failed" + (f" ({code})" if code else "")
        if message:
            label += f": {message}"
        if code in AUTH_CODES:
            return PermanentProviderError(f"{label} ({AUTH_CODES[code]})")
        if code in RATE_LIMIT_CODES:
            return RateLimited(label, self._backoff)
        if code in TRANSIENT_CODES:
            return TransientProviderError(label)
        return PermanentProviderError(label)

    # -- HTTP --------------------------------------------------------------------------

    async def _download_until(self, url: str, deadline: float) -> httpx.Response:
        """Downloads a paid result, trying again after a Transient failure every poll interval
        until `deadline` (event-loop time); the last failure is raised."""
        loop = asyncio.get_running_loop()
        while True:
            remaining = deadline - loop.time()
            try:
                return await self._download(
                    url, timeout=max(MIN_DOWNLOAD_SECONDS, min(self._timeout, remaining))
                )
            except TransientProviderError:
                if remaining - self._poll <= 0:
                    raise
                await asyncio.sleep(self._poll)

    async def _download(self, url: str, *, timeout: float | None = None) -> httpx.Response:
        match = _MEDIA_PATH.fullmatch(urlsplit(url).path)
        if match is None:
            raise UnusableAnswer(f"{NAME}: the result is not a /v1/media/ URL")
        return await self._send("media", "GET", match.group(1), timeout=timeout)

    async def _send(
        self,
        kind: str,
        method: str,
        path: str,
        *,
        units: float | None = None,
        timeout: float | None = None,
        paid: bool = False,
        **kwargs: Any,
    ) -> httpx.Response:
        """`paid`: the request starts paid work (an edit, a video task). A failure after it
        may have reached the gateway (a read timeout, a dropped connection) is then
        Permanent: the work may be done and charged, and only the user's Regenerate may pay
        again. A request that never connected stays Transient."""
        # Never a header, a body, the path or the base URL on the span: see `provider_spans`.
        # The error is raised after the span ends, so the gateway's own words (which can
        # quote muse.ai's reply) are not recorded on it as an exception.
        failure: ProviderError
        with provider_span(f"outfit_{kind}", provider=NAME, model=None, input_units=units) as span:
            try:
                response = await self._http.request(
                    method,
                    f"{self._base_url}{path}",
                    headers=self._headers,
                    timeout=self._timeout if timeout is None else timeout,
                    **kwargs,
                )
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                span.set_attribute(OUTCOME, "connection_error")
                failure = TransientProviderError(f"{NAME}: connection error")
            except httpx.TransportError as exc:
                timed_out = isinstance(exc, httpx.TimeoutException)
                span.set_attribute(OUTCOME, "timeout" if timed_out else "connection_error")
                what = "timeout" if timed_out else "connection error"
                if paid:
                    failure = PermanentProviderError(
                        f"{NAME}: {what} after the request was sent; outcome unknown, "
                        "not sent again: press Regenerate"
                    )
                else:
                    failure = TransientProviderError(f"{NAME}: {what}")
            else:
                span.set_attribute(STATUS, response.status_code)
                if 200 <= response.status_code < 300:
                    return response
                failure = self._http_error(response)
        raise failure

    def _http_error(self, response: httpx.Response) -> ProviderError:
        status = response.status_code
        code, message = None, None
        try:
            error = response.json().get("error")
        except (ValueError, AttributeError):
            error = None
        if isinstance(error, dict):
            code = error.get("code") if isinstance(error.get("code"), str) else None
            message = self._clean(error.get("message"))
        label = f"{NAME}: HTTP {status}" + (f" {code}" if code else "")
        if message:
            label += f": {message}"
        if code in AUTH_CODES or status in (401, 403):
            hint = AUTH_CODES.get(code or "", "check MUSE2API_API_KEY")
            return PermanentProviderError(f"{label} ({hint})")
        if code in RATE_LIMIT_CODES or status == 429:
            return RateLimited(label, _retry_after(response) or self._backoff)
        if code in TRANSIENT_CODES:
            return TransientProviderError(label)
        if code in PERMANENT_CODES:
            return PermanentProviderError(label)
        if status == 408 or 500 <= status <= 599:
            return TransientProviderError(label)
        return PermanentProviderError(label)

    def _clean(self, message: Any) -> str | None:
        """The gateway's own words, for the person reading the job's error: one line,
        bounded, and never the key (a message is not expected to echo it, but it is the
        one thing that must not reach the database or a log)."""
        if not isinstance(message, str) or not message.strip():
            return None
        text = " ".join(message.split()).replace(self._api_key, "[key]")
        return text[:MAX_MESSAGE_CHARS]

    @staticmethod
    def _json(response: httpx.Response) -> Any:
        try:
            return response.json()
        except ValueError:
            raise UnusableAnswer(f"{NAME}: the answer is not JSON") from None


def _fraction(progress: Any) -> float:
    try:
        value = float(progress) / 100
    except (TypeError, ValueError):
        return 0.0
    return min(1.0, max(0.0, value))


def _int_or_none(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _retry_after(response: httpx.Response) -> float | None:
    try:
        seconds = float(response.headers.get("retry-after", ""))
    except ValueError:
        return None
    return seconds if seconds > 0 else None
