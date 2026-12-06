"""Where a frame-reading prompt is sent: one question (text and images) in, the model's
text answer out. The subtitle reader asks through this, so the service behind it
(OpenRouter, muse2api, later another) is a setting, not code."""

import asyncio
import logging
from typing import Any, Protocol, runtime_checkable

import httpx

from localization.config import Settings
from localization.providers.base import OpenAICompatClient
from localization.providers.errors import PermanentProviderError, TransientProviderError

log = logging.getLogger(__name__)

# Pauses before asking muse2api again after a transient failure (about 0.6% of requests
# end in HTTP 504: muse.ai did not start answering within 45 s).
MUSE_RETRY_DELAYS = (10.0, 30.0, 60.0)

# OpenAI chat content parts: {"type": "text", ...} and {"type": "image_url", ...} with a
# base64 data URL. Every service here takes them as they are.
Content = list[dict[str, Any]]


@runtime_checkable
class VisionChat(Protocol):
    @property
    def model_id(self) -> str:
        """Names the service and model. Cached readings are keyed by it, so readings by
        one service are never served as another's."""
        ...

    @property
    def frames_per_read(self) -> int:
        """How many frames one request should carry."""
        ...

    async def ask(self, content: Content, *, units: int) -> str:
        """The answer's text. A transport failure or an answer that is not a chat
        completion raises a provider error; the text itself is the caller's to check."""
        ...


def _answer_text(client: OpenAICompatClient, response: httpx.Response, name: str) -> str:
    try:
        content = client.json(response)["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        # A fresh request can get a proper answer; the activity is retried.
        raise TransientProviderError(f"{name}: unexpected response shape") from None
    return content or ""


class OpenRouterChat:
    """OpenRouter chat completions with reasoning off: a reasoning model left to itself
    spends many times the answer's tokens thinking first."""

    def __init__(self, client: OpenAICompatClient, model: str, *, max_tokens: int = 2500):
        self._client = client
        self._model = model
        self._max_tokens = max_tokens

    @property
    def model_id(self) -> str:
        # The bare model, as before this interface existed, so earlier readings stay cached.
        return self._model

    # Requests run many at a time; a long answer risks the token cap.
    frames_per_read = 8

    async def ask(self, content: Content, *, units: int) -> str:
        response = await self._client.post(
            "/chat/completions",
            units=units,
            json={
                "model": self._model,
                "reasoning": {"enabled": False},
                "max_tokens": self._max_tokens,
                "messages": [{"role": "user", "content": content}],
            },
        )
        return _answer_text(self._client, response, "ocr")


class MuseChat:
    """muse2api: an OpenAI-compatible gateway that drives the muse.ai web chat in a
    browser, with the accounts whose cookies were imported into it.

    Each account answers one request at a time and muse2api fails a request that waits
    too long for a free one (HTTP 503). Requests therefore queue here, `concurrency` at
    a time, and the timeout bounds one answer, not the wait in this queue.

    HTTP 401/402/403 (wrong key, no credit) stop the activity. A transient failure --
    429 (account quota), 502/504 (muse.ai failed or did not start answering in time),
    503 (no free account), a timeout -- is retried here, after a growing pause, so that
    one bad request among the dozens of a step does not fail the whole step; only when
    every retry fails does it reach the activity, which Temporal retries."""

    def __init__(
        self,
        client: OpenAICompatClient,
        model: str,
        *,
        concurrency: int = 1,
        retry_delays: tuple[float, ...] = MUSE_RETRY_DELAYS,
    ):
        self._client = client
        self._model = model
        self._slots = asyncio.Semaphore(concurrency)
        self._retry_delays = retry_delays

    @property
    def model_id(self) -> str:
        return f"muse2api/{self._model}"

    # One request at a time per account: 32 frames take ~45 s, 8 frames ~30 s.
    frames_per_read = 32

    async def ask(self, content: Content, *, units: int) -> str:
        for delay in (*self._retry_delays, None):
            try:
                async with self._slots:
                    response = await self._client.post(
                        "/v1/chat/completions",
                        units=units,
                        json={
                            "model": self._model,
                            "stream": False,
                            "messages": [{"role": "user", "content": content}],
                        },
                    )
                return _answer_text(self._client, response, "muse2api")
            except TransientProviderError as error:
                if delay is None:
                    raise
                log.warning("muse2api: %s; asking again in %.0f s", error, delay)
                # The slot is free while waiting, so other requests go ahead.
                await asyncio.sleep(delay)
        raise AssertionError("unreachable")


def subtitle_chat_from_settings(
    settings: Settings, http: httpx.AsyncClient | None = None
) -> VisionChat:
    """The service that reads dialogue subtitles (`SUBTITLE_READER`)."""
    if settings.subtitle_reader in ("muse", "hybrid"):
        return muse_chat_from_settings(settings, http)
    if not settings.ocr_model:
        raise PermanentProviderError("SUBTITLE_READER=openrouter needs OCR_MODEL")
    key = settings.openrouter_api_key
    client = OpenAICompatClient(
        "ocr",
        settings.openrouter_base_url,
        key.get_secret_value() if key else None,
        timeout_seconds=settings.provider_timeout_seconds,
        http=http,
        provider="openrouter",
        model=settings.ocr_model,
    )
    return OpenRouterChat(client, settings.ocr_model)


def muse_chat_from_settings(settings: Settings, http: httpx.AsyncClient | None = None) -> MuseChat:
    key = settings.muse2api_api_key
    if key is None or not key.get_secret_value():
        raise PermanentProviderError(
            f"SUBTITLE_READER={settings.subtitle_reader} needs MUSE2API_API_KEY"
        )
    client = OpenAICompatClient(
        "muse2api",
        settings.muse2api_base_url,
        key.get_secret_value(),
        timeout_seconds=settings.muse2api_timeout_seconds,
        http=http,
        provider="muse2api",
        model=settings.muse2api_model,
    )
    return MuseChat(client, settings.muse2api_model, concurrency=settings.muse2api_concurrency)
