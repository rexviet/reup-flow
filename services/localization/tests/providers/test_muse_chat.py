import httpx
import pytest

from localization.providers.base import OpenAICompatClient
from localization.providers.errors import PermanentProviderError, TransientProviderError
from localization.providers.vision_chat import MuseChat

ANSWER = {"choices": [{"message": {"content": "ok"}}]}


def muse(statuses, http_calls):
    def handle(request):
        http_calls.append(request)
        status = statuses.pop(0)
        return httpx.Response(status, json=ANSWER if status == 200 else {})

    http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    client = OpenAICompatClient(
        "muse2api", "http://muse2api:18610", "key", timeout_seconds=5, http=http
    )
    return MuseChat(client, "muse-chat", retry_delays=(0, 0, 0))


async def test_a_request_that_times_out_upstream_is_asked_again():
    calls = []
    chat = muse([504, 504, 200], calls)
    assert await chat.ask([{"type": "text", "text": "hi"}], units=1) == "ok"
    assert len(calls) == 3


async def test_the_failure_reaches_the_activity_when_every_retry_fails():
    calls = []
    chat = muse([504, 504, 504, 504], calls)
    with pytest.raises(TransientProviderError):
        await chat.ask([{"type": "text", "text": "hi"}], units=1)
    assert len(calls) == 4


async def test_a_wrong_key_is_not_asked_again():
    calls = []
    chat = muse([401], calls)
    with pytest.raises(PermanentProviderError):
        await chat.ask([{"type": "text", "text": "hi"}], units=1)
    assert len(calls) == 1
