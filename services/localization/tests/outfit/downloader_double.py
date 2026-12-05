"""An in-process double of the downloader's `/internal/outfit-jobs` routes, served through
`httpx.MockTransport`, that keeps real claim state like `outfit.service.ts`:

- every route wants `X-Api-Key` (401 otherwise, the global guard);
- `claim` hands out the oldest pending job under a fresh claim and counts the attempt;
- an input is served only under the current claim (409 otherwise, 404 for an unknown index
  or a key missing from storage);
- `heartbeat` answers 409 once the claim is gone (cancelled, claimed again, finished);
- `provider-task` stores the provider's task id `{claim, task_id}` under the current claim,
  on a video job only (409 otherwise, or when the job already holds another id; 400 for an id
  outside `^[A-Za-z0-9._:-]{1,200}$`); `claim` hands it out again;
- a lease that ran out leaves the job `running` under its old claim (which still works, as
  in the real service) until the next claim takes it;
- `result` takes multipart `claim`, `file`, `meta` or JSON `{claim, error}`; `meta` is strict
  (`width`, `height`, `duration`, `fps`, positive numbers; `duration` required for a video or
  a concat) and the file type is checked against the kind (400 otherwise); a stale claim is
  409; a job cancelled while it ran answers `{state: 'cancelled'}` and keeps nothing.
"""

import itertools
import json
import re
import uuid
from dataclasses import dataclass, field

import httpx

from tests.outfit.muse2api_double import _multipart

API_KEY = "k-downloader-test"
BASE_URL = "http://downloader.test"
META_KEYS = {"width", "height", "duration", "fps"}
TASK_ID = re.compile(r"[A-Za-z0-9._:-]{1,200}")


@dataclass
class FakeJob:
    id: str
    kind: str
    input: dict
    inputs: list[str]
    provider: str | None = "muse2api"
    state: str = "pending"
    claim: str | None = None
    attempts: int = 0
    output: bytes | None = None
    meta: dict | None = None
    error: str | None = None
    provider_task_id: str | None = None
    expired: bool = False
    order: int = 0


@dataclass
class DownloaderDouble:
    files: dict[str, tuple[bytes, str]] = field(default_factory=dict)
    jobs: list[FakeJob] = field(default_factory=list)
    # (job id, claim, index) of every input served.
    input_fetches: list[tuple[str, str, int]] = field(default_factory=list)
    # (job id, claim, answered status) of every heartbeat.
    heartbeats: list[tuple[str, str, int]] = field(default_factory=list)
    # (job id, answered status, body) of every result call.
    results: list[tuple[str, int, dict]] = field(default_factory=list)
    # (job id, claim, task id, answered status) of every provider-task call.
    task_reports: list[tuple[str, str, str, int]] = field(default_factory=list)
    # Called on every heartbeat before it is answered, to change state mid-job.
    on_heartbeat: object = None
    # Called first on every request: may raise a transport error or answer instead of the
    # route (a 5xx, a 413...), to fail the way a real downloader or network can.
    fault: object = None
    # Every request the worker sent, in order.
    requests: list[httpx.Request] = field(default_factory=list)
    _order: itertools.count = field(default_factory=itertools.count)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=BASE_URL, transport=httpx.MockTransport(self.handle))

    # -- set-up and actions of "the user" --------------------------------------------------

    def put(self, key: str, data: bytes, content_type: str) -> str:
        self.files[key] = (data, content_type)
        return key

    def add_job(self, kind: str, input: dict, inputs: list[str], **kwargs) -> FakeJob:
        job = FakeJob(str(uuid.uuid4()), kind, input, inputs, order=next(self._order), **kwargs)
        self.jobs.append(job)
        return job

    def cancel(self, job: FakeJob) -> None:
        job.state, job.claim = "cancelled", None

    def lease_runs_out(self, job: FakeJob) -> None:
        """The lease of the worker holding the job ran out, so the next claim takes it."""
        job.expired = True

    def claim_again(self, job: FakeJob) -> None:
        """The lease ran out and another worker claimed the job."""
        job.claim = str(uuid.uuid4())
        job.attempts += 1

    # -- routes ----------------------------------------------------------------------------

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if callable(self.fault):
            answer = self.fault(request)
            if answer is not None:
                return answer
        if request.headers.get("x-api-key") != API_KEY:
            return httpx.Response(401, json={"message": "Unauthorized"})
        parts = request.url.path.strip("/").split("/")
        if parts[:2] != ["internal", "outfit-jobs"]:
            return httpx.Response(404)
        rest = parts[2:]
        if request.method == "POST" and rest == ["claim"]:
            return self._claim()
        job = self._job(rest[0]) if rest else None
        if job is None:
            return httpx.Response(404, json={"message": "outfit job not found"})
        if request.method == "GET" and len(rest) == 3 and rest[1] == "inputs":
            return self._input(job, rest[2], request.url.params.get("claim"))
        if request.method == "POST" and rest[1:] == ["heartbeat"]:
            return self._heartbeat(job, json.loads(request.content).get("claim"))
        if request.method == "POST" and rest[1:] == ["result"]:
            return self._result(job, request)
        if request.method == "POST" and rest[1:] == ["provider-task"]:
            return self._provider_task(job, json.loads(request.content))
        return httpx.Response(404)

    def _claim(self) -> httpx.Response:
        pending = [
            j for j in self.jobs if j.state == "pending" or (j.state == "running" and j.expired)
        ]
        if not pending:
            return httpx.Response(200, json={"job": None})
        job = min(pending, key=lambda j: j.order)
        job.state, job.claim, job.expired = "running", str(uuid.uuid4()), False
        job.attempts += 1
        return httpx.Response(
            200,
            json={
                "job": {
                    "id": job.id,
                    "claim": job.claim,
                    "project_id": str(uuid.uuid4()),
                    "item_id": str(uuid.uuid4()),
                    "kind": job.kind,
                    "provider": job.provider,
                    "input": job.input,
                    "input_count": len(job.inputs),
                    "attempts": job.attempts,
                    "provider_task_id": job.provider_task_id,
                    "lease_expires_at": "2026-12-02T00:30:00.000Z",
                }
            },
        )

    def _input(self, job: FakeJob, index: str, claim: str | None) -> httpx.Response:
        if job.state != "running" or claim is None or claim != job.claim:
            return httpx.Response(409, json={"message": "Claim không còn hiệu lực"})
        i = int(index)
        if i >= len(job.inputs) or job.inputs[i] not in self.files:
            return httpx.Response(404, json={"message": f"no input {i}"})
        self.input_fetches.append((job.id, claim, i))
        data, content_type = self.files[job.inputs[i]]
        return httpx.Response(200, content=data, headers={"content-type": content_type})

    def _heartbeat(self, job: FakeJob, claim: str | None) -> httpx.Response:
        if callable(self.on_heartbeat):
            self.on_heartbeat(job)
        ok = job.state == "running" and claim == job.claim
        self.heartbeats.append((job.id, claim or "", 200 if ok else 409))
        if not ok:
            return httpx.Response(409, json={"message": "Claim không còn hiệu lực"})
        return httpx.Response(200, json={"lease_expires_at": "2026-12-02T01:00:00.000Z"})

    def _provider_task(self, job: FakeJob, body: dict) -> httpx.Response:
        claim, task_id = body.get("claim"), body.get("task_id")
        if (
            set(body) != {"claim", "task_id"}
            or not isinstance(task_id, str)
            or not TASK_ID.fullmatch(task_id)
        ):
            status = 400
        elif job.state != "running" or claim != job.claim or job.kind != "video":
            status = 409
        elif job.provider_task_id not in (None, task_id):
            status = 409
        else:
            job.provider_task_id, status = task_id, 200
        self.task_reports.append((job.id, claim or "", task_id or "", status))
        if status != 200:
            return httpx.Response(status, json={"message": "refused"})
        return httpx.Response(200, json={"provider_task_id": task_id})

    def _result(self, job: FakeJob, request: httpx.Request) -> httpx.Response:
        content_type = request.headers.get("content-type", "")
        if content_type.startswith("multipart/form-data"):
            parts = {p.name: p for p in _multipart(request)}
            file = parts.get("file")
            claim = parts["claim"].data.decode() if "claim" in parts else None
            body: dict = {"claim": claim, "file": file.data if file else None}
            meta_raw = parts["meta"].data.decode() if "meta" in parts else None
        else:
            body = json.loads(request.content)
            claim, file, meta_raw = body.get("claim"), None, None
            if set(body) != {"claim", "error"} or not body.get("error"):
                return self._answer(job, 400, body, {"message": ["error: required"]})
        if job.state == "cancelled":
            return self._answer(job, 200, body, {"state": "cancelled"})
        if job.state != "running" or claim != job.claim:
            return self._answer(job, 409, body, {"message": "Claim không còn hiệu lực"})
        if file is None:
            job.state, job.claim, job.error = "failed", None, body["error"][:2000]
            return self._answer(job, 200, body, {"state": "failed"})
        meta = json.loads(meta_raw) if meta_raw else {}
        problem = _meta_problem(job.kind, meta) or _file_problem(job.kind, file.data)
        if problem:
            return self._answer(job, 400, body, {"message": [problem]})
        job.state, job.claim, job.output, job.meta = "done", None, file.data, meta
        body["meta"] = meta
        return self._answer(job, 200, body, {"state": "done"})

    def _answer(self, job: FakeJob, status: int, body: dict, answer: dict) -> httpx.Response:
        self.results.append((job.id, status, body))
        return httpx.Response(status, json=answer)

    def _job(self, job_id: str) -> FakeJob | None:
        return next((j for j in self.jobs if j.id == job_id), None)


def _meta_problem(kind: str, meta: object) -> str | None:
    if not isinstance(meta, dict) or set(meta) - META_KEYS:
        return "meta: unrecognized keys"
    for key, value in meta.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            return f"meta.{key}: must be a positive number"
        if key in ("width", "height") and not isinstance(value, int):
            return f"meta.{key}: must be an integer"
    if kind in ("video", "concat") and "duration" not in meta:
        return "meta.duration: required for a video"
    return None


def _file_problem(kind: str, data: bytes) -> str | None:
    if kind in ("video", "concat"):
        return None if data[4:8] == b"ftyp" else f"file: a {kind} job's output must be an mp4"
    is_image = (
        data.startswith(b"\x89PNG")
        or data.startswith(b"\xff\xd8\xff")
        or (data[:4] == b"RIFF" and data[8:12] == b"WEBP")
    )
    return None if is_image else f"file: a {kind} job's output must be an image"
