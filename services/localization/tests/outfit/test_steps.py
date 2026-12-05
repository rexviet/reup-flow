"""The step functions on real tiny media made with ffmpeg in the test.

Each clip's frames carry their own number: frame n has luma 16 + 4n, and each clip has its
own chroma, so a frame read back from any output says which clip and which frame it is.
The reference for "which frame is that" is every frame decoded in order, which does not
share the seeking code under test."""

import io
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from localization.activities.ffmpeg import probe_video
from localization.outfit.muse2api import Muse2ApiProvider
from localization.outfit.providers import InputImage
from localization.outfit.steps import Clip, run_concat, run_frame, run_image, run_video
from localization.providers.errors import PermanentProviderError, UnusableAnswer
from tests.architecture.import_scanner import scan_forbidden_reach
from tests.outfit.muse2api_double import BASE_URL, KEY, Muse2ApiDouble

FPS = 24
SRC = Path(__file__).resolve().parents[2] / "src"


def _clip(path: Path, *, cb: int, size: str = "720x1280", seconds: int = 2, fps: int = FPS) -> Path:
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"color=c=gray:s={size}:r={fps}:d={seconds},format=yuv420p,"
            f"geq=lum='16+4*N':cb={cb}:cr=128",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-qp",
            "0",
            "-pix_fmt",
            "yuv420p",
            str(path),
        ],  # fmt: skip
        check=True,
    )
    return path


def _frames(video: Path, out_dir: Path) -> list[tuple[float, float]]:
    """(luma, blue chroma) at the centre of every frame, decoded in order."""
    out_dir.mkdir()
    subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(video), str(out_dir / "f-%04d.png")],
        check=True,
    )
    return [_colour(path) for path in sorted(out_dir.glob("f-*.png"))]


def _colour(path: Path) -> tuple[float, float]:
    with Image.open(path) as image:
        ycbcr = image.convert("YCbCr")
        w, h = ycbcr.size
        patch = [
            ycbcr.getpixel((w // 2 + dx, h // 2 + dy)) for dx in (-4, 0, 4) for dy in (-4, 0, 4)
        ]
    return (sum(p[0] for p in patch) / len(patch), sum(p[1] for p in patch) / len(patch))


def _nearest(colour: tuple[float, float], reference: list[tuple[float, float]]) -> int:
    return min(
        range(len(reference)),
        key=lambda i: abs(reference[i][0] - colour[0]) + abs(reference[i][1] - colour[1]),
    )


@pytest.fixture(scope="module")
def media(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    root = tmp_path_factory.mktemp("outfit-media")
    return {
        "a": _clip(root / "a.mp4", cb=90),
        "b": _clip(root / "b.mp4", cb=170),
        "small": _clip(root / "small.mp4", cb=130, size="360x640"),
        # 30 fps, so the clip's own frames do not line up with the output's 24 fps grid.
        "fast": _clip(root / "fast.mp4", cb=50, fps=30),
        "root": root,
    }


@pytest.fixture(scope="module")
def reference(media: dict[str, Path]) -> dict[str, list[tuple[float, float]]]:
    return {
        name: _frames(media[name], media["root"] / f"ref-{name}") for name in ("a", "b", "fast")
    }


# -- run_frame -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("seconds", "frame"),
    [(0.0, 0), (1.0, 24), (1.02, 24), (1.05, 25), (1.5, 36), (1.999, 47), (5.0, 47)],
)
def test_run_frame_takes_the_frame_at_or_just_before_the_time(
    media, reference, tmp_path: Path, seconds: float, frame: int
) -> None:
    out = tmp_path / "frame.png"
    taken = run_frame(media["a"], seconds, out)

    assert taken == pytest.approx(frame / FPS, abs=1e-3)
    assert taken <= seconds + 1e-6
    with Image.open(out) as image:
        assert image.size == (720, 1280)
        assert image.format == "PNG"
    assert _nearest(_colour(out), reference["a"]) == frame


def test_run_frame_on_a_file_that_is_not_a_video_is_permanent(tmp_path: Path) -> None:
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"not a video")
    with pytest.raises(PermanentProviderError):
        run_frame(bad, 1.0, tmp_path / "frame.png")


def test_run_frame_refuses_a_negative_time(media, tmp_path: Path) -> None:
    with pytest.raises(PermanentProviderError, match="negative"):
        run_frame(media["a"], -0.1, tmp_path / "frame.png")


# -- run_concat ----------------------------------------------------------------------------


# The user's cut time, as the downloader sends it to both the frame job and the concat:
# on a frame, between two frames, and a frame time read back a little low from a float4.
@pytest.mark.parametrize("user_cut", [1.5, 1.52, 1.5 - 1e-7])
def test_a_hard_cut_joins_at_the_frame_run_frame_took(
    media, reference, tmp_path: Path, user_cut: float
) -> None:
    assert run_frame(media["a"], user_cut, tmp_path / "cut.png") == pytest.approx(1.5, abs=1e-6)
    out = tmp_path / "joined.mp4"
    info = run_concat([Clip(media["a"], user_cut), Clip(media["b"])], "cut", out)

    assert info.duration == pytest.approx(1.5 + 2.0, abs=0.5 / FPS)
    assert info.fps == FPS
    assert (info.width, info.height) == (720, 1280)
    assert probe_video(out).has_audio
    frames = _frames(out, tmp_path / "out")
    assert len(frames) == 36 + 48
    # Clip a up to the frame before the cut frame, then clip b from its first frame: the
    # cut frame (which starts the next outfit) is shown once, as clip b's first frame.
    assert _nearest(frames[35], reference["a"] + reference["b"]) == 35
    assert _nearest(frames[36], reference["a"] + reference["b"]) == len(reference["a"]) + 0
    assert _nearest(frames[-1], reference["a"] + reference["b"]) == len(reference["a"]) + 47


@pytest.mark.parametrize("user_cut", [1.03, 1.52])
def test_a_clip_off_the_output_frame_grid_still_ends_before_the_frame_run_frame_took(
    media, reference, tmp_path: Path, user_cut: float
) -> None:
    taken_png = tmp_path / "cut.png"
    taken = run_frame(media["fast"], user_cut, taken_png)
    taken_index = _nearest(_colour(taken_png), reference["fast"])
    assert taken_index == round(taken * 30)
    out = tmp_path / "joined.mp4"
    info = run_concat([Clip(media["fast"], user_cut), Clip(media["b"])], "cut", out)

    kept = round(taken * FPS)
    assert info.duration == pytest.approx(kept / FPS + 2.0, abs=0.5 / FPS)
    frames = _frames(out, tmp_path / "out")
    last_of_clip = _nearest(frames[kept - 1], reference["fast"] + reference["b"])
    first_of_next = _nearest(frames[kept], reference["fast"] + reference["b"])
    # The taken frame starts the next outfit; this clip shows only frames before it.
    assert last_of_clip < taken_index
    assert first_of_next == len(reference["fast"])


def test_a_flash_overlaps_each_join_by_a_quarter_second(media, reference, tmp_path: Path) -> None:
    out = tmp_path / "flash.mp4"
    info = run_concat([Clip(media["a"], 1.5), Clip(media["b"])], "flash", out)

    assert info.duration == pytest.approx(1.5 + 2.0 - 0.25, abs=0.5 / FPS)
    assert info.fps == FPS
    assert probe_video(out).has_audio
    frames = _frames(out, tmp_path / "out")
    # Mid-flash is much brighter than either clip at that moment.
    middle = round((1.5 - 0.125) * FPS)
    assert frames[middle][0] > max(reference["a"][middle][0], reference["b"][0][0]) + 25


def test_three_clips_with_two_flashes_and_a_cut_last_clip(media, tmp_path: Path) -> None:
    out = tmp_path / "three.mp4"
    clips = [Clip(media["a"], 1.0), Clip(media["b"], 1.5), Clip(media["a"], 1.25)]
    info = run_concat(clips, "flash", out)
    assert info.duration == pytest.approx(1.0 + 1.5 + 1.25 - 2 * 0.25, abs=0.5 / FPS)


def test_every_clip_takes_the_first_clips_size(media, tmp_path: Path) -> None:
    out = tmp_path / "sizes.mp4"
    info = run_concat([Clip(media["small"], 1.0), Clip(media["a"])], "cut", out)
    assert (info.width, info.height) == (360, 640)
    assert info.duration == pytest.approx(3.0, abs=0.5 / FPS)


def test_a_cut_on_the_first_frame_is_permanent(media, tmp_path: Path) -> None:
    with pytest.raises(PermanentProviderError, match="after the clip's first frame"):
        run_concat([Clip(media["a"], 0.01), Clip(media["b"])], "cut", tmp_path / "x.mp4")


def test_a_flash_needs_clips_longer_than_two_flashes(media, tmp_path: Path) -> None:
    with pytest.raises(PermanentProviderError, match="at least 0.5 s"):
        run_concat([Clip(media["a"], 0.3), Clip(media["b"])], "flash", tmp_path / "x.mp4")


def test_an_unknown_transition_or_no_clip_is_permanent(media, tmp_path: Path) -> None:
    with pytest.raises(PermanentProviderError, match="transition"):
        run_concat([Clip(media["a"])], "wipe", tmp_path / "x.mp4")  # type: ignore[arg-type]
    with pytest.raises(PermanentProviderError, match="no clips"):
        run_concat([], "cut", tmp_path / "x.mp4")


# -- run_image and run_video, through the muse2api double -----------------------------------


def _png(size: tuple[int, int]) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, (1, 2, 3)).save(out, format="PNG")
    return out.getvalue()


def _provider(double: Muse2ApiDouble) -> Muse2ApiProvider:
    return Muse2ApiProvider(
        BASE_URL, KEY, http=double.client(), poll_seconds=0.001, video_timeout_seconds=5
    )


FRAME = InputImage(_png((9, 16)), "image/png")


async def test_run_image_reads_the_size_and_type_from_the_pixels() -> None:
    answer = io.BytesIO()
    Image.new("RGB", (72, 128), (5, 5, 5)).save(answer, format="JPEG")
    double = Muse2ApiDouble(image=answer.getvalue())
    media = await run_image(_provider(double), [FRAME, FRAME], "swap", "720x1280")
    assert (media.width, media.height, media.mime) == (72, 128, "image/jpeg")


async def test_run_image_rejects_an_answer_that_is_not_an_image() -> None:
    double = Muse2ApiDouble(image=b"<html>Sorry, I ran into a problem</html>")
    with pytest.raises(UnusableAnswer, match="not a decodable image"):
        await run_image(_provider(double), [FRAME, FRAME], "swap", "720x1280")


async def test_run_video_measures_the_video_instead_of_trusting_the_provider(media) -> None:
    # The double reports 720x1280 for every video; this one is 360x640.
    double = Muse2ApiDouble(video=media["small"].read_bytes())
    seen: list[float] = []

    async def on_progress(value: float) -> None:
        seen.append(value)

    result = await run_video(_provider(double), FRAME, "dance", 8, "720x1280", on_progress)
    assert (result.width, result.height) == (360, 640)
    assert result.duration == pytest.approx(2.0, abs=0.05)
    assert result.fps == FPS
    assert result.mime == "video/mp4"
    assert seen


async def test_run_video_rejects_bytes_that_are_not_a_video() -> None:
    double = Muse2ApiDouble(video=b"\x00\x00\x00\x18ftypmp42 broken")
    with pytest.raises(PermanentProviderError):
        await run_video(_provider(double), FRAME, "dance", 8, "720x1280")


# -- boundaries ----------------------------------------------------------------------------

# What a claim loop or the downloader client would bring in. Phase 6 adds its own modules.
NOT_FROM_STEPS = (
    "httpx",
    "psycopg",
    "localization.outfit.muse2api",
    "localization.outfit.registry",
    "localization.outfit.worker",
    "localization.outfit.downloader_client",
    "localization.review_worker",
)


def test_the_steps_do_not_reach_the_worker_loop_or_an_http_client() -> None:
    assert scan_forbidden_reach(SRC, SRC / "localization/outfit/steps.py", NOT_FROM_STEPS) == []


def test_control_a_step_importing_an_http_client_is_caught(tmp_path: Path) -> None:
    src = tmp_path / "src"
    for rel, body in {
        "localization/__init__.py": "",
        "localization/outfit/__init__.py": "",
        "localization/outfit/client.py": "import httpx\n",
        "localization/outfit/steps.py": "from localization.outfit import client\n",
    }.items():
        path = src / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
    violations = scan_forbidden_reach(src, src / "localization/outfit/steps.py", NOT_FROM_STEPS)
    assert {v.import_name for v in violations} == {"httpx"}
