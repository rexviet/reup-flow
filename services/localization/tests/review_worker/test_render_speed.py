import json
import os
import shutil
import subprocess
import threading

import pytest

from localization.review_worker.final_render import run_cli
from localization.review_worker.render_speed import atempo_chain, rescale_srt, speed_command


@pytest.mark.parametrize(
    ("factor", "chain"),
    [(1.5, [1.5]), (2.5, [2.0, 1.25]), (3.0, [2.0, 1.5]), (0.5, [0.5]), (2.0, [2.0]), (0.8, [0.8])],
)
def test_atempo_chain_keeps_each_stage_within_half_to_double(factor, chain):
    assert atempo_chain(factor) == chain


SRT = (
    "1\n00:00:00,000 --> 00:00:01,500\nXin chào\n\n"
    "2\n00:00:03,001 --> 00:01:00,000\nDòng hai --> vẫn là chữ\n00:00:09,000 cũng vậy\n"
)


def test_rescale_srt_divides_the_cue_times_and_keeps_the_text():
    assert rescale_srt(SRT, 150) == (
        "1\n00:00:00,000 --> 00:00:01,000\nXin chào\n\n"
        "2\n00:00:02,001 --> 00:00:40,000\nDòng hai --> vẫn là chữ\n00:00:09,000 cũng vậy\n"
    )


def test_rescale_srt_rounds_to_the_millisecond_and_keeps_crlf():
    # 1 ms / 1.5 = 0.667 -> 1; 2 ms -> 1.333 -> 1; 1 h at 300 % = 20 min.
    text = (
        "1\r\n00:00:00,001 --> 00:00:00,002\r\nA\r\n\r\n2\r\n01:00:00,000 --> 01:00:00,005\r\nB\r\n"
    )
    assert rescale_srt(text, 150) == (
        "1\r\n00:00:00,001 --> 00:00:00,001\r\nA\r\n\r\n2\r\n00:40:00,000 --> 00:40:00,003\r\nB\r\n"
    )
    assert "00:20:00,000 --> 00:20:00,002" in rescale_srt(text, 300)
    assert "02:00:00,000 --> 02:00:00,010" in rescale_srt(text, 50)


def test_rescale_srt_never_ends_a_cue_after_the_sped_video():
    out = rescale_srt("1\n00:00:05,000 --> 00:00:06,000\nX\n", 150, max_ms=3999)
    assert out == "1\n00:00:03,333 --> 00:00:03,999\nX\n"


def test_rescale_srt_of_an_empty_file_is_empty():
    assert rescale_srt("", 150) == ""


def probe(path) -> dict[str, float]:
    body = json.loads(
        subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,duration",
             "-show_entries", "format=duration", "-of", "json", str(path)],
            capture_output=True, check=True,
        ).stdout
    )  # fmt: skip
    found = {s["codec_type"]: float(s["duration"]) for s in body["streams"]}
    found["format"] = float(body["format"]["duration"])
    return found


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="needs ffmpeg"
)
def test_a_real_six_second_clip_at_150_percent_lasts_four_seconds(tmp_path):
    src, dst = tmp_path / "in.mp4", tmp_path / "out.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=6",
         "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(src)],
        check=True, capture_output=True,
    )  # fmt: skip
    run_cli(
        speed_command(shutil.which("ffmpeg"), src, dst, 150, 25),
        cwd=tmp_path, env={"PATH": os.environ["PATH"]}, log_path=tmp_path / "log",
        timeout_s=120, renew_every_s=3600, renew=lambda: True, cancelled=threading.Event(),
        name="ffmpeg",
    )  # fmt: skip
    got = probe(dst)
    assert got["format"] == pytest.approx(4.0, abs=0.06)
    assert abs(got["video"] - got["audio"]) <= 0.05
