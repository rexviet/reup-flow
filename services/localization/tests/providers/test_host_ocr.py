import json

import httpx
import pytest

from localization.config import Settings
from localization.providers.errors import TransientProviderError
from localization.providers.host_ocr import HostOcr, HybridSubtitleReader, static_marks, sure_text
from localization.providers.vision_ocr import SubtitleReader


def strip(*lines, height=100, width=1000):
    return {
        "height": height,
        "width": width,
        "lines": [{"text": t, "score": s, "box": [0, y0, 100, y1]} for t, s, y0, y1 in lines],
    }


def test_a_sure_frame_keeps_only_the_lines_in_the_subtitle_rows():
    result = strip(("你好", 0.99, 40, 60), ("logo", 0.5, 0, 10), ("下面", 0.4, 92, 100))
    assert sure_text(result, 0.9) == "你好"


def test_a_low_score_line_in_the_subtitle_rows_makes_the_frame_unsure():
    assert sure_text(strip(("你好", 0.85, 40, 60)), 0.9) is None


def test_a_frame_with_no_text_is_sure_and_empty():
    assert sure_text(strip(), 0.9) == ""


def test_a_whole_frame_is_always_asked():
    assert sure_text(strip(("你好", 0.99, 400, 420), height=1366, width=768), 0.9) is None


class FakeOcr:
    def __init__(self, results):
        self.results = results

    async def read(self, frames):
        return self.results[: len(frames)]


class FakeMuse:
    model_id = "muse2api/muse-chat"
    frames_per_read = 1

    def __init__(self):
        self.asked = []

    async def ask(self, content, *, units):
        times = [
            int(part["text"].split()[2])
            for part in content
            if part["type"] == "text" and part["text"].startswith("Frame at")
        ]
        self.asked.append(times)
        return json.dumps({"readings": [{"time_ms": t, "text": f"muse{t}"} for t in times]})


async def test_only_unsure_frames_are_asked_and_order_is_kept():
    ocr = FakeOcr(
        [
            strip(("一", 0.99, 40, 60)),
            strip(("二", 0.5, 40, 60)),
            strip(),
            strip(("四", 0.7, 40, 60)),
        ]
    )
    muse = FakeMuse()
    reader = HybridSubtitleReader(ocr, muse, min_score=0.9)
    result = await reader.read_subtitles([(0, b"a"), (500, b"b"), (1000, b"c"), (1500, b"d")])
    assert [(r.time_ms, r.text) for r in result.readings] == [
        (0, "一"),
        (500, "muse500"),
        (1000, ""),
        (1500, "muse1500"),
    ]
    assert muse.asked == [[500], [1500]]


async def test_a_host_that_cannot_be_reached_is_transient():
    def refuse(request):
        raise httpx.ConnectError("refused")

    async with httpx.AsyncClient(transport=httpx.MockTransport(refuse)) as http:
        with pytest.raises(TransientProviderError):
            ocr = HostOcr("http://host.docker.internal:18620", timeout_seconds=5, http=http)
            await ocr.read([b"x"])


def test_hybrid_is_chosen_by_the_setting():
    settings = Settings(subtitle_reader="hybrid", muse2api_api_key="key")
    reader = SubtitleReader.from_settings(settings)
    assert isinstance(reader, HybridSubtitleReader)
    assert reader.model_id == "hybrid/rapidocr-3.10.0@0.9/marks-1+muse2api/muse-chat"


def test_a_known_watermark_is_removed_and_does_not_make_the_frame_unsure():
    assert sure_text(strip(("即梦片场和闺蜜穿书", 0.99, 40, 60)), 0.9) == "和闺蜜穿书"
    assert sure_text(strip(("即梦片场", 0.5, 40, 60), ("你好", 0.99, 40, 60)), 0.9) == "你好"


def test_text_that_starts_the_lines_of_many_frames_is_a_logo():
    said = ["你好", "走吧", "为什么", "不要", "好的"] * 4
    results = [strip((f"台标台标{text}", 0.99, 40, 60)) for text in said]
    marks = static_marks(results)
    assert "台标台标" in marks
    assert sure_text(results[2], 0.9, marks) == "为什么"


def test_a_line_held_for_a_few_frames_is_not_a_logo():
    results = [strip(("我们走吧", 0.99, 40, 60)) for _ in range(6)] + [
        strip((f"另一句{i}", 0.99, 40, 60)) for i in range(40)
    ]
    assert "我们走吧" not in static_marks(results)
