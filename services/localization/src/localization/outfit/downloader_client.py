"""The outfit worker's side of the downloader's internal routes (`/internal/outfit-jobs`).

Media moves only through these routes: inputs are streamed down under the job's claim and
the output is posted back with it, so the worker never holds storage credentials. Every
call sends the downloader's shared `API_KEY` as `X-Api-Key`.
"""

import asyncio
import json
import logging
from pathlib import Path

import httpx

log = logging.getLogger("outfit-worker")

KINDS = ("image", "video", "frame", "concat")
RESULT_ATTEMPTS = 3
RESULT_RETRY_SECONDS = 10.0
CLAIM_TIMEOUT = httpx.Timeout(30.0, connect=5.0)
HEARTBEAT_TIMEOUT = httpx.Timeout(30.0, connect=5.0)
# An input is at most a few MB (an image) or about 20 MB (a video): the read timeout is per
# chunk, not for the whole file.
INPUT_TIMEOUT = httpx.Timeout(60.0, connect=5.0)
# The downloader takes up to 200 MB and streams it into storage (R2 on the lite stack)
# before it answers.
RESULT_TIMEOUT = httpx.Timeout(300.0, connect=5.0)


class DownloaderError(RuntimeError):
    """The downloader could not be reached or answered something unexpected. The job is
    left to its lease: it is handed out again when the lease runs out."""


class JobGone(RuntimeError):
    """The job is no longer this worker's: cancelled, deleted, or its lease ran out and it
    was claimed again (the downloader answers 409 or 404 under this claim)."""


class TaskIdRefused(DownloaderError):
    """The downloader refused the task id itself (400): sending it again cannot help."""


class InputMissing(RuntimeError):
    """The job names an input the downloader cannot serve. Retrying cannot help."""


class DownloaderClient:
    def __init__(
        self, http: httpx.AsyncClient, api_key: str, retry_pause: float = RESULT_RETRY_SECONDS
    ):
        self.http = http
        self.headers = {"X-Api-Key": api_key}
        self.retry_pause = retry_pause

    async def claim(self) -> dict | None:
        """The oldest waiting job under a fresh claim, or None."""
        try:
            response = await self.http.post(
                "/internal/outfit-jobs/claim", headers=self.headers, json={}, timeout=CLAIM_TIMEOUT
            )
        except httpx.TransportError as exc:
            raise DownloaderError(f"claim failed: {type(exc).__name__}") from None
        if response.status_code != 200:
            raise DownloaderError(f"claim answered HTTP {response.status_code}")
        try:
            job = response.json().get("job")
        except (ValueError, AttributeError):
            raise DownloaderError("claim did not answer a JSON object") from None
        if job is None:
            return None
        if not (
            isinstance(job, dict)
            and isinstance(job.get("id"), str)
            and isinstance(job.get("claim"), str)
            and isinstance(job.get("input"), dict)
            and isinstance(job.get("input_count"), int)
            and isinstance(job.get("provider_task_id"), (str, type(None)))
        ):
            raise DownloaderError("claim answered a job without id, claim, input or input_count")
        return job

    async def input(self, job_id: str, claim: str, index: int, dest: Path) -> str:
        """Streams input `index` into `dest`; answers its content type."""
        url = f"/internal/outfit-jobs/{job_id}/inputs/{index}"
        try:
            async with self.http.stream(
                "GET", url, params={"claim": claim}, headers=self.headers, timeout=INPUT_TIMEOUT
            ) as response:
                if response.status_code == 409:
                    raise JobGone(f"input {index}: the claim is no longer current")
                if response.status_code == 404:
                    # The job itself may be gone (deleted project) or only this input.
                    raise InputMissing(f"input {index} of the job could not be found")
                if response.status_code != 200:
                    raise DownloaderError(f"input {index} answered HTTP {response.status_code}")
                with dest.open("wb") as out:
                    async for chunk in response.aiter_bytes():
                        out.write(chunk)
                return response.headers.get("content-type", "application/octet-stream")
        except httpx.TransportError as exc:
            raise DownloaderError(f"input {index} failed: {type(exc).__name__}") from None

    async def heartbeat(self, job_id: str, claim: str) -> None:
        """Extends the lease. Raises `JobGone` when the claim is gone (cancelled included),
        `DownloaderError` when the downloader cannot say."""
        try:
            response = await self.http.post(
                f"/internal/outfit-jobs/{job_id}/heartbeat",
                headers=self.headers,
                json={"claim": claim},
                timeout=HEARTBEAT_TIMEOUT,
            )
        except httpx.TransportError as exc:
            raise DownloaderError(f"heartbeat failed: {type(exc).__name__}") from None
        if response.status_code in (404, 409):
            raise JobGone(f"heartbeat answered HTTP {response.status_code}")
        if response.status_code != 200:
            raise DownloaderError(f"heartbeat answered HTTP {response.status_code}")

    async def record_task(self, job_id: str, claim: str, task_id: str) -> None:
        """Stores the provider's task id with the job, so a job handed out again after this
        worker died resumes that task instead of paying for a new one. Raises `JobGone` when
        the claim is gone (409), `TaskIdRefused` for a 400, `DownloaderError` otherwise. A
        404 is not taken as the job being gone: a downloader without this route answers 404
        too, and the heartbeat (a route as old as the claim) says reliably whether it is."""
        try:
            response = await self.http.post(
                f"/internal/outfit-jobs/{job_id}/provider-task",
                headers=self.headers,
                json={"claim": claim, "task_id": task_id},
                timeout=HEARTBEAT_TIMEOUT,
            )
        except httpx.TransportError as exc:
            raise DownloaderError(f"task id not stored: {type(exc).__name__}") from None
        if response.status_code == 409:
            raise JobGone("task id refused: HTTP 409")
        if response.status_code == 400:
            raise TaskIdRefused(f"task id refused: HTTP 400: {response.text[:200]}")
        if response.status_code != 200:
            raise DownloaderError(f"task id not stored: HTTP {response.status_code}")

    async def result(
        self, job_id: str, claim: str, file: Path, mime: str, meta: dict
    ) -> httpx.Response | None:
        """Posts the output file and its meta under the claim."""
        fields = {"claim": claim, "meta": json.dumps(meta, allow_nan=False)}

        def send() -> dict:
            # Opened per attempt: a retry must send the file from its start.
            return {
                "data": fields,
                "files": {"file": (f"output{file.suffix}", file.open("rb"), mime)},
            }

        return await self._post_result(job_id, send)

    async def fail(self, job_id: str, claim: str, error: str) -> httpx.Response | None:
        """Posts the job's error under the claim; the downloader fails the job."""
        return await self._post_result(job_id, lambda: {"json": {"claim": claim, "error": error}})

    async def _post_result(self, job_id: str, body) -> httpx.Response | None:
        """The last answer; None when it is not known.

        Sends again only when the downloader certainly did not take the request: it could not
        be reached, or it answered 5xx. Never after a read timeout: the downloader may still
        be storing the first copy."""
        response = None
        for attempt in range(RESULT_ATTEMPTS):
            if attempt:
                await asyncio.sleep(self.retry_pause)
            kwargs = body()
            try:
                response = await self.http.post(
                    f"/internal/outfit-jobs/{job_id}/result",
                    headers=self.headers,
                    timeout=RESULT_TIMEOUT,
                    **kwargs,
                )
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                response = None
                log.warning("job %s: result not delivered: %s", job_id, type(exc).__name__)
                continue
            except httpx.TransportError as exc:
                log.warning(
                    "job %s: no answer to the result (%s); not sent again",
                    job_id,
                    type(exc).__name__,
                )
                return None
            finally:
                for _, (_, handle, _) in kwargs.get("files", {}).items():
                    handle.close()
            if response.status_code < 500:
                return response
            log.warning("job %s: result answered HTTP %s", job_id, response.status_code)
        return response
