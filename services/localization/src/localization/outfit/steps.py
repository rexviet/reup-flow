"""The four steps of an outfit-change video, as pure functions: input bytes or paths and
parameters in, a result out. They know nothing about claims, the downloader's HTTP API or
a database, so the claim loop calls them now and a Temporal activity can call them later.

Every failure is a `ProviderError`: `TransientProviderError` is worth another attempt,
`PermanentProviderError` is not (the same inputs fail the same way).
"""

import asyncio
import io
import json
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from PIL import Image, UnidentifiedImageError

from localization.activities.ffmpeg import _run, probe_video, run_ffmpeg
from localization.outfit.providers import (
    GeneratedMedia,
    ImageProvider,
    InputImage,
    OnProgress,
    OnSubmitted,
    VideoProvider,
)
from localization.providers.errors import PermanentProviderError, UnusableAnswer

Transition = Literal["cut", "flash"]

OUTPUT_FPS = 24
FLASH_SECONDS = 0.25
IMAGE_MIMES = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}


@dataclass(frozen=True)
class MediaInfo:
    width: int
    height: int
    fps: float
    duration: float


@dataclass(frozen=True)
class Clip:
    path: Path
    # The cut time the user picked, the same value the frame job was given. The concat
    # finds the frame `run_frame` takes at that time (at or before it) and ends the clip
    # just before it: the next clip starts from that frame, so it is not shown twice.
    # None keeps the whole clip.
    cut_seconds: float | None = None


async def run_image(
    provider: ImageProvider, inputs: Sequence[InputImage], prompt: str, size: str
) -> GeneratedMedia:
    """One image edit. The answer must decode as an image; its size and type are read
    from the pixels, not from the provider."""
    media = await provider.edit(inputs, prompt, size=size)
    try:
        with Image.open(io.BytesIO(media.data)) as image:
            image.load()
            width, height, kind = image.width, image.height, image.format
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
        raise UnusableAnswer("image: the provider's answer is not a decodable image") from None
    mime = IMAGE_MIMES.get(kind or "")
    if mime is None:
        raise UnusableAnswer(f"image: unsupported image type {kind}")
    return GeneratedMedia(data=media.data, mime=mime, width=width, height=height)


async def run_video(
    provider: VideoProvider,
    frame: InputImage,
    prompt: str,
    seconds: int,
    size: str,
    on_progress: OnProgress | None = None,
    *,
    task_id: str | None = None,
    on_submitted: OnSubmitted | None = None,
) -> GeneratedMedia:
    """One image-to-video generation. With `task_id` (a task an earlier attempt already
    paid for) that task is resumed and nothing is submitted; otherwise a new task is
    submitted and its id handed to `on_submitted`. Duration, size and fps come from
    ffprobe on the bytes; what the provider says about them is not trusted."""
    if task_id is not None:
        media = await provider.resume(task_id, on_progress=on_progress)
    else:
        media = await provider.from_first_frame(
            frame,
            prompt,
            seconds=seconds,
            size=size,
            on_progress=on_progress,
            on_submitted=on_submitted,
        )
    info = await asyncio.to_thread(_probe_bytes, media.data)
    if info.duration <= 0:
        raise UnusableAnswer("video: the provider's video has no measurable length")
    return GeneratedMedia(
        data=media.data,
        mime="video/mp4" if media.mime in ("", "application/octet-stream") else media.mime,
        width=info.width,
        height=info.height,
        duration=info.duration,
        fps=info.fps,
    )


def run_frame(video_path: Path, seconds: float, out_path: Path) -> float:
    """Writes the frame shown at `seconds` (the frame at that time or the last one before
    it) as a full-resolution PNG, and returns that frame's time from the clip's first
    frame. `run_concat` given the same `seconds` ends the clip just before this frame.
    Blocking: call it from a thread in async code."""
    if seconds < 0:
        raise PermanentProviderError("frame: the cut time is negative")
    times = _frame_times(video_path)
    index = _frame_at_or_before(times, seconds)
    run_ffmpeg(
        [
            "-i",
            str(video_path),
            "-vf",
            f"select=eq(n\\,{index})",
            "-frames:v",
            "1",
            "-fps_mode",
            "passthrough",
            "-an",
            "-c:v",
            "png",
            "-f",
            "image2",
            "-update",
            "1",
            str(out_path),
        ],  # fmt: skip
        timeout=120,
    )
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise PermanentProviderError("frame: ffmpeg wrote no frame")
    return times[index]  # type: ignore[return-value]


def run_concat(clips: Sequence[Clip], transition: Transition, out_path: Path) -> MediaInfo:
    """Joins the clips into one mp4: every clip at 24 fps, the first clip's size and
    yuv420p, each cut at its `cut_seconds`, joined with a hard cut or a 0.25 s flash to
    white, with a silent stereo AAC track. Blocking: call it from a thread in async code."""
    if not clips:
        raise PermanentProviderError("concat: no clips")
    if transition not in ("cut", "flash"):
        raise PermanentProviderError(f"concat: unknown transition {transition!r}")
    infos = [probe_video(clip.path) for clip in clips]
    # libx264 with yuv420p needs an even size.
    width, height = infos[0].width // 2 * 2, infos[0].height // 2 * 2
    trims: list[str] = []
    frames: list[int] = []
    for clip, info in zip(clips, infos, strict=True):
        if clip.cut_seconds is None:
            trims.append("")
            length = info.duration_ms / 1000
        else:
            if clip.cut_seconds < 0:
                raise PermanentProviderError("concat: the cut time is negative")
            # Cut in the clip's own frames, before the frame rate changes, by the rule
            # `run_frame` uses: the frame it took and every frame after it are dropped.
            times = _frame_times(clip.path)
            cut_frame = _frame_at_or_before(times, clip.cut_seconds)
            if cut_frame == 0:
                raise PermanentProviderError("concat: a cut must be after the clip's first frame")
            trims.append(f"trim=end_frame={cut_frame},setpts=PTS-STARTPTS,")
            length = times[cut_frame]  # type: ignore[assignment]
        frames.append(max(1, round(length * OUTPUT_FPS)))
    durations = [count / OUTPUT_FPS for count in frames]
    flash = transition == "flash" and len(clips) > 1
    if flash and min(durations) < 2 * FLASH_SECONDS:
        raise PermanentProviderError(
            f"concat: every clip must last at least {2 * FLASH_SECONDS} s for a flash"
        )

    parts = [
        f"[{i}:v]setpts=PTS-STARTPTS,{trim}fps={OUTPUT_FPS},trim=end_frame={count},"
        f"setpts=PTS-STARTPTS,scale={width}:{height}:force_original_aspect_ratio=decrease,"
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v{i}]"
        for i, (trim, count) in enumerate(zip(trims, frames, strict=True))
    ]
    if len(clips) == 1:
        parts.append("[v0]null[v]")
    elif not flash:
        parts.append(
            "".join(f"[v{i}]" for i in range(len(clips))) + f"concat=n={len(clips)}:v=1:a=0[v]"
        )
    else:
        previous, elapsed = "v0", 0.0
        for i in range(1, len(clips)):
            elapsed += durations[i - 1] - FLASH_SECONDS
            label = "v" if i == len(clips) - 1 else f"x{i}"
            parts.append(
                f"[{previous}][v{i}]xfade=transition=fadewhite:"
                f"duration={FLASH_SECONDS}:offset={elapsed:.6f}[{label}]"
            )
            previous = label
    inputs = [arg for clip in clips for arg in ("-i", str(clip.path))]
    run_ffmpeg(
        [
            *inputs,
            "-f",
            "lavfi",
            "-i",
            "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-filter_complex",
            ";".join(parts),
            "-map",
            "[v]",
            "-map",
            f"{len(clips)}:a",
            "-shortest",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-r",
            str(OUTPUT_FPS),
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            str(out_path),
        ],  # fmt: skip
        timeout=900,
    )
    return _media_info(out_path)


def _frame_at_or_before(times: Sequence[float | None], seconds: float) -> int:
    """The index of the frame shown at `seconds`. The cut arrives as the user picked it
    (a double precision column); the tolerance only absorbs rounding in the frame times
    ffprobe prints, so a cut exactly on a frame takes that frame."""
    return max(i for i, t in enumerate(times) if t is not None and t <= seconds + 1e-6)


def _frame_times(video_path: Path) -> list[float | None]:
    """Each video frame's time from the first frame, in the order ffmpeg's filters count
    them. A frame without a timestamp keeps its place (None), so an index from this list
    is the same frame for `select` and `trim`."""
    result = _run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "frame=pts_time,best_effort_timestamp_time",
            "-of",
            "json",
            str(video_path),
        ],  # fmt: skip
        what="ffprobe",
        timeout=120,
    )
    if result.returncode != 0:
        raise PermanentProviderError("ffprobe: the video could not be read")
    stamps: list[float | None] = []
    try:
        for frame in json.loads(result.stdout).get("frames") or []:
            raw = next(
                (v for k in ("pts_time", "best_effort_timestamp_time")
                 if (v := frame.get(k)) not in (None, "N/A")),
                None,
            )  # fmt: skip
            stamps.append(None if raw is None else float(raw))
    except (ValueError, TypeError, AttributeError):
        raise PermanentProviderError("ffprobe: unexpected frame list") from None
    first = next((t for t in stamps if t is not None), None)
    if first is None:
        raise PermanentProviderError("no_video_stream")
    return [None if t is None else t - first for t in stamps]


def _media_info(path: Path) -> MediaInfo:
    info = probe_video(path)
    return MediaInfo(
        width=info.width, height=info.height, fps=float(info.fps), duration=info.duration_ms / 1000
    )


def _probe_bytes(data: bytes) -> MediaInfo:
    with tempfile.TemporaryDirectory(prefix="outfit-probe-") as tmp:
        path = Path(tmp) / "video.mp4"
        path.write_bytes(data)
        return _media_info(path)
