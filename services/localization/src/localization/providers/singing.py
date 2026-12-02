import asyncio
import base64
import json
import re

import httpx

from localization.config import Settings
from localization.providers.base import OpenAICompatClient
from localization.providers.errors import TransientProviderError

# Two different questions about the same clip; a clip is sung only when both say so. Measured on
# one video (27 clips): either question alone on the original audio had no mistakes, on the
# separated vocals each read one spoken line as sung.
LABEL_PROMPT = (
    "Listen to this audio clip from a video. Decide whether the human voice in it is SINGING "
    "(sung lyrics over a melody) or SPEECH (spoken dialogue, shouting, crying, talking). "
    "There may be two voices at once, a song playing and an actor talking over it: if anyone "
    "talks anywhere in the clip, the answer is speech. "
    'Reply with JSON only: {"label": "singing"} or {"label": "speech"}.'
)
MELODY_PROMPT = (
    "Listen to this clip. Does the voice hold sustained pitched notes that follow a musical "
    "melody (as in a song), rather than the rising and falling intonation of ordinary talking, "
    "shouting or acting? If someone talks over a song playing behind, answer false. "
    'Reply with JSON only: {"melodic": true} or {"melodic": false}.'
)
# A song can play while someone talks over it; the transcript then holds what was said. Read
# as text, a spoken line (a name called, a question, an order) is told from a lyric. Measured
# on two videos: the light audio model answered differently each time, a text model with its
# reasoning on found the lines the user heard as talk and kept rap and lyrics sung.
LYRICS_PROMPT = (
    "Below are the transcribed lines of a short drama video, in order, as `id<TAB>text`. "
    "Lines marked * were heard while a song plays. For EACH marked line decide: is it a "
    "LYRIC of the song (sung or rapped words: poetic, imagery, feelings, hooks, any "
    "language), or TALK, a character in the scene speaking over the music (said to someone "
    "present, calling a name, a question or answer, an order, everyday chatter continuing "
    "the dialogue of the unmarked lines)? "
    'Reply with JSON only: {"<id>": "lyric" or "talk", ...} for every marked id.'
)
_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$")


class SingingDetector:
    """Asks an audio-capable model (chat completions, `input_audio`) whether a vocals
    clip is sung."""

    def __init__(
        self,
        base_url: str,
        api_key: str | None,
        model: str,
        *,
        lyrics_model: str | None = None,
        timeout_seconds: float = 120.0,
        http: httpx.AsyncClient | None = None,
    ) -> None:
        self._model = model
        self._lyrics_model = lyrics_model or model
        self._client = OpenAICompatClient(
            "singing",
            base_url,
            api_key,
            timeout_seconds=timeout_seconds,
            http=http,
            provider="openrouter",
            model=model,
        )

    @property
    def model_id(self) -> str:
        return self._model

    @property
    def lyrics_model_id(self) -> str:
        return self._lyrics_model

    async def is_singing(self, wav: bytes) -> bool:
        """True only when both questions say the clip is sung."""
        label, melodic = await asyncio.gather(
            self._ask(wav, LABEL_PROMPT, "label"), self._ask(wav, MELODY_PROMPT, "melodic")
        )
        if label not in ("singing", "speech") or not isinstance(melodic, bool):
            raise TransientProviderError("singing: the reply is not the requested JSON")
        return label == "singing" and melodic

    async def spoken_lines(self, lines: list[tuple[int, str, bool]]) -> set[int]:
        """Of the lines marked sung (`(id, text, sung)`, in order), the ones whose words
        are a character talking rather than lyrics. Asked of the text model."""
        marked = {i for i, _, sung in lines if sung}
        text = "\n".join(f"{'*' if sung else ' '}{i}\t{t}" for i, t, sung in lines)
        labels = await self._post(
            {
                "model": self._lyrics_model,
                "messages": [{"role": "user", "content": LYRICS_PROMPT + "\n\n" + text}],
            }
        )
        if not isinstance(labels, dict) or not all(v in ("lyric", "talk") for v in labels.values()):
            raise TransientProviderError("singing: the reply is not the requested JSON")
        return {i for i in marked if labels.get(str(i)) == "talk"}

    async def _ask(self, wav: bytes, prompt: str, field: str) -> object:
        reply = await self._post(
            {
                "model": self._model,
                # The answer is a few tokens of JSON; reasoning would only cost.
                "reasoning": {"enabled": False},
                "max_tokens": 50,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": prompt},
                            {
                                "type": "input_audio",
                                "input_audio": {
                                    "data": base64.b64encode(wav).decode("ascii"),
                                    "format": "wav",
                                },
                            },
                        ],
                    }
                ],
            }
        )
        try:
            return reply[field]  # type: ignore[index]
        except (KeyError, IndexError, TypeError):
            raise TransientProviderError("singing: the reply is not the requested JSON") from None

    async def _post(self, body: dict) -> object:
        """The JSON object the model replied with."""
        response = await self._client.post("/chat/completions", units=1, json=body)
        try:
            raw = self._client.json(response)["choices"][0]["message"]["content"]
            return json.loads(_FENCE_RE.sub("", raw.strip()))
        except (KeyError, IndexError, TypeError, AttributeError, ValueError):
            # A fresh call can repair a malformed reply; answers already given are cached by
            # the caller.
            raise TransientProviderError("singing: the reply is not the requested JSON") from None

    @classmethod
    def from_settings(
        cls, settings: Settings, http: httpx.AsyncClient | None = None
    ) -> "SingingDetector | None":
        """None when no `SINGING_MODEL` is set: nothing is asked, every segment is speech."""
        if not settings.singing_model:
            return None
        key = settings.openrouter_api_key
        return cls(
            settings.openrouter_base_url,
            key.get_secret_value() if key else None,
            settings.singing_model,
            lyrics_model=settings.localizer_model,
            timeout_seconds=settings.provider_timeout_seconds,
            http=http,
        )
