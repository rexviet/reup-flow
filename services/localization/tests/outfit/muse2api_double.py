"""An in-process double of muse2api, served through `httpx.MockTransport`.

It follows muse2api's source (commit efc06dd), not the plan's paraphrase of it:
- every `/v1/*` route but media wants the bearer key and answers 401 `invalid_api_key`
  without it; `/v1/media/{name}` is public;
- an error is the OpenAI body `{error: {message, type, code}}`, with muse2api's statuses
  (a dead muse.ai session is a 502 `upstream_auth_failed`, quota a 429
  `upstream_quota_exhausted`, the key's own credit a 402 `insufficient_balance`);
- an image edit reads `image`/`image[]` files from a real multipart body, rejects `mask`,
  and answers b64 or a media URL;
- a video is a task: `queued` on submit, `running` while polled, then `succeeded` with
  `result = {url, mime, width, height}`, or `failed` with `error = {message, code}`;
- media URLs are built on the gateway's public base, which the worker cannot reach.
"""

import base64
import email.parser
import email.policy
import itertools
import json
from dataclasses import dataclass, field
from typing import Literal
from urllib.parse import urlsplit

import httpx

KEY = "k-muse-test"
HOST = "muse2api.test"
BASE_URL = f"http://{HOST}"
# Where muse2api's own `public_base` points, e.g. a Cloudflare tunnel. Not reachable here.
PUBLIC_BASE = "https://muse.public.example"

ERROR_TYPES = {
    400: "invalid_request_error",
    401: "authentication_error",
    402: "insufficient_quota",
    404: "invalid_request_error",
    429: "rate_limit_error",
    502: "upstream_error",
    503: "server_error",
    504: "upstream_error",
}

VideoOutcome = Literal["succeeded", "failed", "never", "no_url", "cancelled", "odd_status"]


@dataclass
class Part:
    name: str
    data: bytes
    content_type: str | None


@dataclass
class Muse2ApiDouble:
    image: bytes = b""
    video: bytes = b""
    # The edit route's answer: the image as base64, or a media URL (ignoring response_format).
    image_answer: Literal["b64", "url"] = "b64"
    # When set, the edit route answers this error instead: (status, code, message).
    image_error: tuple[int, str, str] | None = None
    image_error_headers: dict[str, str] = field(default_factory=dict)
    video_outcome: VideoOutcome = "succeeded"
    # Polls that see `running` before the task ends.
    running_polls: int = 2
    task_error: dict | None = None
    # Polls whose connection fails before the gateway answers.
    dropped_polls: int = 0
    # Media downloads whose connection fails before the gateway answers.
    dropped_media: int = 0
    # The shape of a new task's id (muse2api's is `task_` and 16 hex digits).
    task_id_format: str = "task_{:016x}"
    # muse2api's `public_base` setting, which may carry a path prefix.
    public_base: str = PUBLIC_BASE
    requests: list[httpx.Request] = field(default_factory=list)
    edits: list[list[Part]] = field(default_factory=list)
    videos: list[dict] = field(default_factory=list)
    _media: dict[str, tuple[bytes, str]] = field(default_factory=dict)
    _tasks: dict[str, dict] = field(default_factory=dict)
    _ids: itertools.count = field(default_factory=itertools.count)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle))

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.host != HOST:
            raise httpx.ConnectError("unreachable host", request=request)
        path = request.url.path
        if request.method == "GET" and path.startswith("/v1/media/"):
            if self.dropped_media > 0:
                self.dropped_media -= 1
                raise httpx.ConnectError("connection reset", request=request)
            return self._get_media(path.removeprefix("/v1/media/"))
        if request.headers.get("authorization") != f"Bearer {KEY}":
            return _error(401, "invalid_api_key", "invalid or missing API key")
        if request.method == "POST" and path == "/v1/images/edits":
            return self._edit(request)
        if request.method == "POST" and path == "/v1/videos":
            return self._create_video(request)
        if request.method == "GET" and path.startswith("/v1/videos/"):
            return self._poll(request, path.removeprefix("/v1/videos/"))
        return _error(404, "not_found", "Not Found")

    # -- routes ------------------------------------------------------------------------

    def _edit(self, request: httpx.Request) -> httpx.Response:
        parts = _multipart(request)
        if any(p.name == "mask" for p in parts):
            return _error(400, "invalid_request", "mask is not supported")
        files = [p for p in parts if p.name in ("image", "image[]") and p.content_type]
        if not files:
            return _error(400, "invalid_request", "at least one image file is required")
        if len(files) > 4:
            return _error(400, "invalid_request", "at most 4 reference images are supported")
        fields = {p.name: p.data.decode() for p in parts if p.content_type is None}
        if not fields.get("prompt"):
            return _error(400, "invalid_request", "String should have at least 1 character")
        self.edits.append(parts)
        if self.image_error is not None:
            status, code, message = self.image_error
            return _error(status, code, message, self.image_error_headers)
        if self.image_answer == "url" or fields.get("response_format", "url") == "url":
            item = {"revised_prompt": None, "url": self._save(self.image, "image/png", "img")}
        else:
            item = {"revised_prompt": None, "b64_json": base64.b64encode(self.image).decode()}
        return httpx.Response(200, json={"created": 1, "data": [item], "cost_usd": 0.0})

    def _create_video(self, request: httpx.Request) -> httpx.Response:
        try:
            body = json.loads(request.content)
        except ValueError:
            return _error(400, "invalid_request", "body is not JSON")
        if not body.get("prompt"):
            return _error(400, "invalid_request", "prompt: String should have at least 1 character")
        duration = body.get("duration")
        if duration is not None and not (isinstance(duration, int) and 1 <= duration <= 60):
            return _error(400, "invalid_request", "duration: must be between 1 and 60")
        image = body.get("image") or ""
        if not image.startswith("data:"):
            return _error(400, "invalid_request", "image must be a data URL")
        self.videos.append(body)
        task = {
            "id": self.task_id_format.format(next(self._ids)),
            "object": "video",
            "status": "queued",
            "progress": 0,
            "created_at": 1,
            "model": "muse-video",
            "result": None,
            "error": None,
            "cost_usd": 0.0,
            "_polls": 0,
        }
        self._tasks[task["id"]] = task
        return _task_response(task)

    def _poll(self, request: httpx.Request, task_id: str) -> httpx.Response:
        task = self._tasks.get(task_id)
        if task is None:
            return _error(404, "not_found", f"video task '{task_id}' not found")
        if self.dropped_polls > 0:
            self.dropped_polls -= 1
            raise httpx.ConnectError("connection reset", request=request)
        task["_polls"] += 1
        if task["status"] in ("succeeded", "failed", "cancelled"):
            return _task_response(task)
        if self.video_outcome == "never" or task["_polls"] <= self.running_polls:
            task["status"] = "running"
            task["progress"] = min(99, 30 * task["_polls"])
            return _task_response(task)
        if self.video_outcome in ("succeeded", "no_url"):
            task["status"], task["progress"] = "succeeded", 100
            url = self._save(self.video, "video/mp4", "vid")
            task["result"] = {"url": url, "mime": "video/mp4", "width": 720, "height": 1280}
            if self.video_outcome == "no_url":
                del task["result"]["url"]
        elif self.video_outcome == "failed":
            task["status"] = "failed"
            task["error"] = self.task_error or {
                "message": "upstream failed",
                "code": "upstream_error",
            }
        elif self.video_outcome == "cancelled":
            task["status"] = "cancelled"
        else:
            task["status"] = "archived"
        return _task_response(task)

    def _get_media(self, name: str) -> httpx.Response:
        if name not in self._media:
            return _error(404, "not_found", f"media '{name}' not found")
        data, mime = self._media[name]
        return httpx.Response(200, content=data, headers={"content-type": mime})

    def _save(self, data: bytes, mime: str, prefix: str) -> str:
        name = f"{prefix}_{next(self._ids):08x}.{mime.split('/')[1]}"
        self._media[name] = (data, mime)
        return f"{self.public_base}/v1/media/{name}"

    def hosts(self) -> set[str]:
        return {urlsplit(str(r.url)).hostname or "" for r in self.requests}


def _task_response(task: dict) -> httpx.Response:
    return httpx.Response(200, json={k: v for k, v in task.items() if not k.startswith("_")})


def _error(
    status: int, code: str, message: str, headers: dict[str, str] | None = None
) -> httpx.Response:
    body = {
        "error": {"message": message, "type": ERROR_TYPES.get(status, "server_error"), "code": code}
    }
    return httpx.Response(status, json=body, headers=headers or {})


def _multipart(request: httpx.Request) -> list[Part]:
    head = f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode()
    message = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(head + request.read())
    return [
        Part(
            name=part.get_param("name", header="content-disposition"),
            data=part.get_payload(decode=True),
            content_type=part.get("content-type"),
        )
        for part in message.iter_parts()
    ]
