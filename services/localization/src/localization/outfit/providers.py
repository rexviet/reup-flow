"""What an image or video provider takes and returns. A provider is chosen by name
(`registry.py`), so the step functions and the worker loop never name one.

Every provider failure is a `ProviderError`: `TransientProviderError` is worth another
attempt, `PermanentProviderError` is not. `RateLimited` is transient but should wait
longer before the next attempt."""

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from localization.providers.errors import TransientProviderError

# Called with the provider's progress, 0.0 to 1.0, during a long generation. The worker
# loop renews its lease from it; under Temporal it becomes an activity heartbeat.
OnProgress = Callable[[float], Awaitable[None]]
# Called with the provider's task id as soon as a paid generation exists, before it is
# polled. The worker stores it with the downloader, so a job handed out again after its
# worker died resumes that task (`VideoProvider.resume`) instead of paying for a new one.
OnSubmitted = Callable[[str], Awaitable[None]]


@dataclass(frozen=True)
class InputImage:
    data: bytes
    mime: str


@dataclass(frozen=True)
class GeneratedMedia:
    data: bytes
    mime: str
    width: int | None = None
    height: int | None = None
    duration: float | None = None
    fps: float | None = None


class RateLimited(TransientProviderError):
    """The provider (or the account behind it) is out of quota or rate limited. Retry,
    but not before `retry_after_seconds`."""

    def __init__(self, message: str, retry_after_seconds: float) -> None:
        super().__init__(message)
        self.retry_after_seconds = retry_after_seconds


@runtime_checkable
class ImageProvider(Protocol):
    async def edit(
        self, images: Sequence[InputImage], prompt: str, *, size: str
    ) -> GeneratedMedia: ...


@runtime_checkable
class VideoProvider(Protocol):
    async def from_first_frame(
        self,
        frame: InputImage,
        prompt: str,
        *,
        seconds: int,
        size: str,
        on_progress: OnProgress | None = None,
        on_submitted: OnSubmitted | None = None,
    ) -> GeneratedMedia: ...

    async def resume(
        self, task_id: str, *, on_progress: OnProgress | None = None
    ) -> GeneratedMedia:
        """Waits for a task an earlier attempt submitted (and reported through
        `on_submitted`), and downloads its video. Never submits: the task is paid for."""
        ...
