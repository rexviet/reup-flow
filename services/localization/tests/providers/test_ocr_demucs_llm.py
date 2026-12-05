import json
import os
import stat
from pathlib import Path

import pytest
from tests.support.stub_server import Scenario, StubServer

from localization.config import ConfigError, Settings
from localization.providers.bbox import normalize_bbox
from localization.providers.demucs import DemucsSeparator
from localization.providers.errors import (
    PermanentProviderError,
    TransientProviderError,
    UnusableAnswer,
)
from localization.providers.llm import model_for
from localization.providers.vision_ocr import SubtitleReader, VisionOcr


@pytest.mark.parametrize(
    "fmt, raw, expected",
    [
        ("xyxy_px", [100, 600, 900, 680], (100, 600, 800, 80)),
        ("xyxy_norm1", [0.1, 0.8, 0.9, 0.9], (192, 864, 1536, 108)),
        ("xyxy_norm1000", [100, 800, 900, 900], (192, 864, 1536, 108)),
        ("yxyx_norm1000", [800, 100, 900, 900], (192, 864, 1536, 108)),
    ],
)
def test_bbox_formats_normalise_to_pixel_xywh(fmt: str, raw: list[float], expected: tuple) -> None:
    box = normalize_bbox(raw, fmt, 1920, 1080)  # type: ignore[arg-type]
    assert (box.x, box.y, box.w, box.h) == expected


def test_bbox_is_clamped_to_the_frame_and_empty_boxes_are_refused() -> None:
    box = normalize_bbox([-50, 1000, 5000, 5000], "xyxy_px", 1920, 1080)
    assert (box.x, box.y, box.x + box.w, box.y + box.h) == (0, 1000, 1920, 1080)
    with pytest.raises(PermanentProviderError):
        normalize_bbox([10, 10, 10, 50], "xyxy_px", 1920, 1080)
    with pytest.raises(PermanentProviderError):
        normalize_bbox([5000, 5000, 6000, 6000], "xyxy_px", 1920, 1080)
    with pytest.raises(PermanentProviderError):
        normalize_bbox([1, 2, 3], "xyxy_px", 1920, 1080)  # type: ignore[arg-type]


def _ocr_settings(stub: StubServer, monkeypatch: pytest.MonkeyPatch, fmt: str | None) -> Settings:
    monkeypatch.setenv("VOICESTUDIO_ALLOW_PRIVATE_HTTP_CIDRS", "127.0.0.0/8")
    monkeypatch.setenv("OPENROUTER_BASE_URL", stub.url)
    monkeypatch.setenv("OPENROUTER_API_KEY", "or-key")
    monkeypatch.setenv("OCR_MODEL", "vision/model")
    if fmt:
        monkeypatch.setenv("OCR_BBOX_FORMAT", fmt)
    return Settings()


def _chat(content: str) -> dict:
    return {"choices": [{"message": {"content": content}}]}


async def test_vision_ocr_posts_the_frame_and_returns_a_pixel_box(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body=_chat('```json\n{"bbox": [100, 800, 900, 900]}\n```'))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_norm1000"))
    box = await ocr.detect_region(b"\x89PNGdata", 1920, 1080)
    assert box is not None and (box.x, box.y, box.w, box.h) == (192, 864, 1536, 108)
    request = stub.requests[0]
    assert request.path == "/chat/completions"
    body = json.loads(request.body)
    assert body["model"] == "vision/model"
    assert body["messages"][0]["content"][1]["image_url"]["url"].startswith(
        "data:image/png;base64,"
    )


async def test_source_ocr_returns_literal_timestamped_words_without_asr(stub, monkeypatch):
    stub.scenario = Scenario(
        json_body=_chat(
            '{"readings":[{"time_ms":25000,"text":"人分三六九等"},'
            '{"time_ms":27000,"text":"肉分五花三层"}]}'
        )
    )
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    result = await ocr.read_subtitles([(25000, b"frame1"), (27000, b"frame2")])
    assert result.readings[0].text == "人分三六九等"
    body = json.loads(stub.requests[0].body)
    assert sum(x["type"] == "image_url" for x in body["messages"][0]["content"]) == 2
    assert "ASR" not in body["messages"][0]["content"][0]["text"]


async def test_lyric_ocr_keeps_the_lyrics_and_leaves_the_dialogue_out(stub, monkeypatch):
    stub.scenario = Scenario(
        json_body=_chat(
            '{"readings":[{"time_ms":25000,"lyric":"也簪花 倚一窗月光","dialogue":""},'
            '{"time_ms":27000,"lyric":"","dialogue":"如此精彩的歌舞"}]}'
        )
    )
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    result = await ocr.read_lyrics([(25000, b"frame1"), (27000, b"frame2")])
    assert [(r.time_ms, r.text) for r in result.readings] == [
        (25000, "也簪花 倚一窗月光"),
        (27000, ""),
    ]


async def test_lyric_ocr_rejects_invented_timestamps(stub, monkeypatch):
    stub.scenario = Scenario(
        json_body=_chat('{"readings":[{"time_ms":999,"lyric":"词","dialogue":""}]}')
    )
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(TransientProviderError):
        await ocr.read_lyrics([(25, b"frame")])


@pytest.mark.parametrize(
    "readings",
    [
        [],
        [{"time_ms": 999, "text": "words"}],
        [{"time_ms": 25, "text": "words", "translation": "invented"}],
    ],
)
async def test_source_ocr_rejects_missing_invented_timestamps_and_extra_fields(
    stub, monkeypatch, readings
):
    stub.scenario = Scenario(json_body=_chat(json.dumps({"readings": readings})))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(TransientProviderError):
        await ocr.read_subtitles([(25, b"frame")])


async def test_vision_ocr_null_bbox_means_no_burned_in_subtitles(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body=_chat('{"bbox": null}'))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    assert await ocr.detect_region(b"x", 100, 100) is None


async def test_vision_ocr_box_outside_the_frame_is_an_unusable_answer(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Real model answer for a 576x1024 frame: pixels of a larger image.
    stub.scenario = Scenario(json_body=_chat('{"bbox": [324, 1408, 756, 1458]}'))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(UnusableAnswer):
        await ocr.detect_region(b"x", 576, 1024)


async def test_vision_ocr_box_with_wrong_arity_is_an_unusable_answer(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body=_chat('{"bbox": [1, 2, 3]}'))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(UnusableAnswer):
        await ocr.detect_region(b"x", 576, 1024)


# A real reply (reasoning off): prose instead of JSON, for a frame with no subtitle.
PROSE_REPLY = (
    "Looking at the frame, there is no burned-in subtitle text present; the visible text "
    '(such as "1920\'s AMOY" and "T4航站楼") appears to be part of the background signage.'
)


async def test_vision_ocr_prose_reply_is_an_unusable_answer_not_a_failed_provider(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body=_chat(PROSE_REPLY))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(UnusableAnswer) as caught:
        await ocr.detect_region(b"x", 100, 100)
    assert isinstance(caught.value, PermanentProviderError)  # callers that tolerate it opt in


async def test_a_reply_that_is_not_a_chat_completion_is_a_failed_provider(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body={"error": "wrong endpoint"})
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(PermanentProviderError) as caught:
        await ocr.detect_region(b"x", 100, 100)
    assert not isinstance(caught.value, UnusableAnswer)


async def test_every_ocr_request_asks_for_an_answer_without_reasoning_and_caps_it(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub.scenario = Scenario(json_body=_chat('{"bbox": null}'))
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    await ocr.detect_region(b"\xff\xd8x", 100, 100)
    await ocr.detect_region(b"\x89PNGx", 100, 100)
    assert len(stub.requests) == 2
    for request in stub.requests:
        body = json.loads(request.body)
        assert body["reasoning"] == {"enabled": False}
        assert body["max_tokens"] == 200
        assert body["model"] == "vision/model"  # and the rest of the body is untouched


@pytest.mark.parametrize(
    "content",
    [
        "",  # nothing came back
        None,  # a null message content
        '{"bbox": [100, 800, 9',  # cut off by the token cap
        '```json\n{"bbox": [100,',
    ],
)
async def test_an_empty_or_cut_off_reply_is_an_unusable_answer_not_a_crash(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch, content: str | None
) -> None:
    """Permanent, so the activity fails without being retried: the same frame would
    be answered the same way."""
    stub.scenario = Scenario(
        json_body={"choices": [{"message": {"content": content}, "finish_reason": "length"}]}
    )
    ocr = VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    with pytest.raises(UnusableAnswer):
        await ocr.detect_region(b"x", 100, 100)
    assert len(stub.requests) == 1  # no retry inside the provider


def test_vision_ocr_refuses_to_build_without_a_bbox_format(
    stub: StubServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    with pytest.raises(PermanentProviderError, match="OCR_BBOX_FORMAT"):
        VisionOcr.from_settings(_ocr_settings(stub, monkeypatch, None))


# --- demucs -----------------------------------------------------------------

FAKE_DEMUCS = """#!/bin/sh
# argv: demucs --two-stems=vocals -o OUT -- INPUT
out="$3"
[ "$4" = "--" ] || { echo "no -- before the input" >&2; exit 3; }
[ -f "$5" ] || { echo "input is not a file" >&2; exit 4; }
mkdir -p "$out/htdemucs/track"
echo v > "$out/htdemucs/track/vocals.wav"
echo b > "$out/htdemucs/track/no_vocals.wav"
printf '%s\\n' "$@" > "$out/argv.txt"
"""


def _fake_binary(tmp_path: Path, body: str = FAKE_DEMUCS) -> str:
    path = tmp_path / "fake-demucs"
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


def test_demucs_runs_without_a_shell_and_a_dash_leading_path_is_a_file(tmp_path: Path) -> None:
    audio = tmp_path / "-rf evil;touch pwned.wav"
    audio.write_bytes(b"RIFF")
    work_dir, vocals, background = DemucsSeparator(_fake_binary(tmp_path)).separate(audio)
    try:
        assert vocals.read_text().strip() == "v" and background.read_text().strip() == "b"
        argv = (work_dir / "argv.txt").read_text().splitlines()
        assert argv[argv.index("--") + 1] == str(audio)
        assert not (Path.cwd() / "pwned.wav").exists()
    finally:
        import shutil

        shutil.rmtree(work_dir)


def test_demucs_work_dir_is_a_fresh_temp_dir_not_derived_from_the_input(tmp_path: Path) -> None:
    audio = tmp_path / "7312345678901234567.wav"
    audio.write_bytes(b"RIFF")
    sep = DemucsSeparator(_fake_binary(tmp_path))
    first, *_ = sep.separate(audio)
    second, *_ = sep.separate(audio)
    try:
        assert first != second
        assert "7312345678901234567" not in str(first)
    finally:
        import shutil

        shutil.rmtree(first)
        shutil.rmtree(second)


def test_demucs_failure_is_permanent_and_leaves_no_work_dir(tmp_path: Path) -> None:
    import tempfile

    before = set(Path(tempfile.gettempdir()).glob("demucs-*"))
    binary = _fake_binary(tmp_path, "#!/bin/sh\nexit 1\n")
    with pytest.raises(PermanentProviderError):
        DemucsSeparator(binary).separate(tmp_path / "missing.wav")
    assert set(Path(tempfile.gettempdir()).glob("demucs-*")) == before


def test_demucs_timeout_is_transient(tmp_path: Path) -> None:
    binary = _fake_binary(tmp_path, "#!/bin/sh\nexec sleep 5\n")
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"x")
    with pytest.raises(TransientProviderError):
        DemucsSeparator(binary, timeout_seconds=0.3).separate(audio)


def test_demucs_missing_binary_is_permanent(tmp_path: Path) -> None:
    with pytest.raises(PermanentProviderError):
        DemucsSeparator(str(tmp_path / "nope")).separate(tmp_path / "a.wav")


# --- llm --------------------------------------------------------------------


def test_model_for_uses_the_configured_base_url_and_strips_the_prefix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VOICESTUDIO_ALLOW_PRIVATE_HTTP_CIDRS", "127.0.0.0/8")
    monkeypatch.setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setenv("OPENROUTER_API_KEY", "or-key")
    monkeypatch.setenv("LOCALIZER_MODEL", "openai:deepseek/deepseek-v4-pro")
    model = model_for("localizer", Settings())
    assert model.model_name == "deepseek/deepseek-v4-pro"
    assert str(model.base_url).startswith("http://127.0.0.1:9/v1")


def test_model_for_requires_a_model_and_a_key(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ConfigError, match="DUBBER_MODEL"):
        model_for("dubber", Settings())
    monkeypatch.setenv("DUBBER_MODEL", "m")
    with pytest.raises(ConfigError, match="OPENROUTER_API_KEY"):
        model_for("dubber", Settings())


def test_environment_is_not_mutated_by_loading_settings() -> None:
    before = dict(os.environ)
    Settings()
    assert dict(os.environ) == before


def _muse_settings(stub: StubServer, monkeypatch: pytest.MonkeyPatch) -> Settings:
    monkeypatch.setenv("SUBTITLE_READER", "muse")
    monkeypatch.setenv("MUSE2API_BASE_URL", stub.url)
    monkeypatch.setenv("MUSE2API_API_KEY", "muse-key")
    return _ocr_settings(stub, monkeypatch, "xyxy_px")


async def test_muse_reads_subtitles_through_its_openai_compatible_endpoint(stub, monkeypatch):
    stub.scenario = Scenario(
        json_body=_chat('{"readings":[{"time_ms":25000,"text":"人分三六九等"}]}')
    )
    reader = SubtitleReader.from_settings(_muse_settings(stub, monkeypatch))
    result = await reader.read_subtitles([(25000, b"\xff\xd8frame")])
    assert result.readings[0].text == "人分三六九等"
    assert reader.model_id == "muse2api/muse-chat"
    request = stub.requests[0]
    assert request.path == "/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer muse-key"
    body = json.loads(request.body)
    assert body["model"] == "muse-chat" and body["stream"] is False
    assert "reasoning" not in body
    content = body["messages"][0]["content"]
    assert content[0]["text"].startswith("Read the dialogue subtitles")
    assert content[2]["image_url"]["url"].startswith("data:image/jpeg;base64,")


async def test_a_muse_answer_cut_off_before_its_end_is_retried(stub, monkeypatch):
    # Measured: muse2api dropped the end of 11 answers in 378.
    stub.scenario = Scenario(json_body=_chat('{"readings":[{"time_ms":25000,"text":"人分'))
    reader = SubtitleReader.from_settings(_muse_settings(stub, monkeypatch))
    with pytest.raises(TransientProviderError):
        await reader.read_subtitles([(25000, b"frame")])


@pytest.mark.parametrize(
    "status, error",
    [
        (401, PermanentProviderError),  # wrong key
        (402, PermanentProviderError),  # no credit
        (429, TransientProviderError),  # account quota
        (502, TransientProviderError),  # muse.ai failed
        (503, TransientProviderError),  # no free account
    ],
)
async def test_muse_failures_stop_or_retry_by_status(stub, monkeypatch, status, error):
    stub.scenario = Scenario(status=status)
    reader = SubtitleReader.from_settings(_muse_settings(stub, monkeypatch))
    with pytest.raises(error):
        await reader.read_subtitles([(25000, b"frame")])


async def test_openrouter_subtitle_reader_asks_the_ocr_model_as_before(stub, monkeypatch):
    stub.scenario = Scenario(json_body=_chat('{"readings":[{"time_ms":25,"text":"好"}]}'))
    reader = SubtitleReader.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))
    await reader.read_subtitles([(25, b"frame")])
    # The bare model: readings cached before the reader became a setting stay valid.
    assert reader.model_id == "vision/model"
    body = json.loads(stub.requests[0].body)
    assert stub.requests[0].path == "/chat/completions"
    assert body["reasoning"] == {"enabled": False} and body["max_tokens"] == 2500


async def test_muse_requests_queue_one_at_a_time(stub, monkeypatch):
    import asyncio

    stub.scenario = Scenario(
        delay_seconds=0.2, json_body=_chat('{"readings":[{"time_ms":25,"text":"好"}]}')
    )
    reader = SubtitleReader.from_settings(_muse_settings(stub, monkeypatch))
    loop = asyncio.get_running_loop()
    start = loop.time()
    await asyncio.gather(*(reader.read_subtitles([(25, b"f")]) for _ in range(3)))
    assert loop.time() - start >= 0.6


def test_muse_reader_without_a_key_refuses_to_start(stub, monkeypatch):
    monkeypatch.setenv("SUBTITLE_READER", "muse")
    monkeypatch.delenv("MUSE2API_API_KEY", raising=False)
    with pytest.raises(PermanentProviderError):
        SubtitleReader.from_settings(_ocr_settings(stub, monkeypatch, "xyxy_px"))


def test_muse_base_url_may_be_a_compose_service_over_http_but_not_a_public_host(monkeypatch):
    monkeypatch.setenv("SUBTITLE_READER", "muse")
    monkeypatch.setenv("MUSE2API_BASE_URL", "http://muse2api:18610")
    assert Settings().muse2api_base_url == "http://muse2api:18610"
    monkeypatch.setenv("MUSE2API_BASE_URL", "http://muse.example.com")
    with pytest.raises(ValueError, match="MUSE2API_BASE_URL"):
        Settings()
