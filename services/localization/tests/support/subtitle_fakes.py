"""A scripted model for the subtitle translator, and the real track it is run on.

The model is a `FunctionModel`: the agent, its output parsing and the checks around it run for
real; only the words of the answer are scripted. The track is what the vision reader really
read from video 7404760082623319347 (fixtures/sub_track_7404760082623319347/raw_ocr_2fps.json).
"""

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    ToolCallPart,
    UserPromptPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel

from localization.activities.read_source_subtitles import read_lines
from localization.contracts.source_subtitles import SourceSubtitleLine

FIXTURES = Path(__file__).parent.parent / "fixtures/sub_track_7404760082623319347"
LABELS = json.loads((FIXTURES / "labels_0_25s.json").read_text())["lines"]
RAW = json.loads((FIXTURES / "raw_ocr_2fps.json").read_text())

# A fluent Vietnamese reading of the first 13 lines, in the length of a subtitle.
VI_FIRST_13 = (
    "Thật không ngờ",
    "Món xá xíu kiểu Hồng Kông con tôi thích nhất",
    "Hóa ra ở nhà cũng làm được",
    "Không cần thêm một giọt nước",
    "Vẫn ra xá xíu thơm ngọt, mềm và mọng nước",
    "Cách làm này cũng rất đơn giản",
    "Chỉ cần có nồi cơm điện là làm xong dễ dàng",
    "Hơn nữa tự làm thì yên tâm",
    "Con ăn cũng càng yên tâm hơn",
    "Cùng xem mình làm thế nào nhé",
    "Hôm nay mình ra chợ mua hai cân thịt nạc vai này",
    "Hết 50 tệ",
    "Không biết chỗ các bạn bao nhiêu tiền một cân nhỉ",
)

Line = dict[str, object]
Answer = Callable[[list[int]], list[Line]]


async def real_track() -> list[SourceSubtitleLine]:
    """The 64 lines the reader found in the real video."""
    said = {r["time_ms"]: r["text"] for r in RAW["readings"]}

    async def read(times):
        return {t: said[t] for t in times}

    return await read_lines(read, RAW["duration_ms"])


def translated(line_id: int, text: str | None = None) -> Line:
    vi = (
        text
        if text is not None
        else (VI_FIRST_13[line_id] if line_id < len(VI_FIRST_13) else f"Câu số {line_id}")
    )
    return {"id": line_id, "text_vi": vi, "status": "translated", "reason": None}


def translate_all(ids: list[int]) -> list[Line]:
    return [translated(i) for i in ids]


def unresolved(line_id: int, reason: str) -> Line:
    return {"id": line_id, "text_vi": "", "status": "unresolved", "reason": reason}


def prompt_text(messages: list[ModelMessage]) -> str:
    for message in reversed(messages):
        if isinstance(message, ModelRequest):
            for part in message.parts:
                if isinstance(part, UserPromptPart) and isinstance(part.content, str):
                    return part.content
    raise AssertionError("no user prompt")


def requested_ids(prompt: str) -> list[int]:
    found = re.search(r"The line ids are \[?([\d, ]*)\]?\.", prompt)
    assert found, prompt[:200]
    return [int(n) for n in re.findall(r"\d+", found.group(1))]


@dataclass
class ScriptedTranslator:
    """Answers its n-th request with `answers[n]` (the last repeats). Records every prompt."""

    answers: Sequence[Answer] = (translate_all,)
    prompts: list[str] = field(default_factory=list)
    settings: list = field(default_factory=list)

    def _respond(self, messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        prompt = prompt_text(messages)
        answer = self.answers[min(len(self.prompts), len(self.answers) - 1)]
        self.prompts.append(prompt)
        self.settings.append(info.model_settings)
        payload = {"lines": answer(requested_ids(prompt))}
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name, payload)])

    def model(self) -> FunctionModel:
        async def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
            return self._respond(messages, info)

        return FunctionModel(respond, model_name="scripted-subtitle-translator")
