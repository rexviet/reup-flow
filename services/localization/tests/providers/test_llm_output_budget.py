"""The Dubber's tool loop must not reserve an unbounded provider output budget."""

import json

import httpx
import pytest
from pydantic_ai import Agent

from localization.config import Settings
from localization.providers.llm import model_for


@pytest.mark.parametrize("explicit_cap", [None, 2048])
async def test_dubber_fits_provider_reservation_and_preserves_smaller_call_cap(
    explicit_cap: int | None,
) -> None:
    received = []

    def provider(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        received.append(body)
        # OpenRouter reserves the declared maximum before generating an answer.
        # With no declared maximum this model defaults to 65,536, even for one word.
        maximum = body.get("max_completion_tokens", body.get("max_tokens", 65536))
        if maximum > 32768:
            return httpx.Response(
                402,
                json={"error": {"message": "Requested output exceeds available credits"}},
            )
        return httpx.Response(
            200,
            json={
                "id": "reply",
                "object": "chat.completion",
                "created": 1,
                "model": "test/model",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "ok"},
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    settings = Settings(openrouter_api_key="test", localizer_model="test/model")
    async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as http:
        model = model_for("dubber", settings, http)
        result = await Agent(model).run(
            "short reply", model_settings={"max_tokens": explicit_cap} if explicit_cap else None
        )
    assert result.output == "ok"
    assert len(received) == 1
    assert received[0]["max_completion_tokens"] == (explicit_cap or 32768)
