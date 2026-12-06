"""Smoke tool for the outfit providers against a real muse2api: one image edit, one
image-to-video, or one frame cut, through the same step functions the worker calls.

    cd services/localization
    uv run python scripts/outfit_spike.py image --prompt-file P --out DIR CHARACTER OUTFIT [BG]
    uv run python scripts/outfit_spike.py video --prompt-file P --out DIR FRAME
    uv run python scripts/outfit_spike.py frame --at SECONDS --out FRAME.png VIDEO

Images are sent in the order given. The gateway URL and key come from `MUSE2API_BASE_URL`
and `MUSE2API_API_KEY` if set, otherwise from `docker compose --profile outfit config`
(run from the repo root, so it follows `COMPOSE_FILE`; for the lite stack set
`COMPOSE_FILE=docker-compose.lite.yml COMPOSE_ENV_FILES=.env,.env.lite`), with the port
published on 127.0.0.1. The key is never printed.

Each `image` and `video` run writes the result and `<kind>-log.json` into `--out`: the
time taken, every gateway answer seen (method, path, HTTP status, task status and
progress; never a header or a body), and for a video what ffprobe measures. These calls
spend real muse.ai credit: nothing here retries a paid call.
"""

import argparse
import asyncio
import json
import mimetypes
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from pydantic import SecretStr

from localization.outfit.muse2api import Muse2ApiProvider, sniff_image_mime
from localization.outfit.providers import InputImage
from localization.outfit.settings import OutfitSettings
from localization.outfit.steps import run_frame, run_image, run_video

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVICE = "muse2api"
CONTAINER_PORT = 18610


def gateway() -> tuple[str, str]:
    """(base URL, key): the environment first, else the compose config's muse2api service."""
    base = os.environ.get("MUSE2API_BASE_URL", "").strip()
    key = os.environ.get("MUSE2API_API_KEY", "").strip()
    if base and key:
        return base, key
    result = subprocess.run(
        ["docker", "compose", "--profile", "outfit", "config", "--format", "json"],
        cwd=REPO_ROOT,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        sys.exit("docker compose config failed (is COMPOSE_FILE right?)")
    service = json.loads(result.stdout).get("services", {}).get(SERVICE)
    if not service:
        sys.exit(f"the compose config has no {SERVICE} service")
    key = key or str((service.get("environment") or {}).get("MUSE2API_API_KEY") or "").strip()
    if not key:
        sys.exit("MUSE2API_API_KEY is empty in the compose config: set it in .env")
    if not base:
        published = [
            p.get("published")
            for p in service.get("ports") or []
            if p.get("target") == CONTAINER_PORT and p.get("host_ip") == "127.0.0.1"
        ]
        if not published:
            sys.exit(f"{SERVICE} publishes no 127.0.0.1 port for {CONTAINER_PORT}")
        base = f"http://127.0.0.1:{published[0]}"
    return base, key


class Recorder:
    """Every gateway answer, without headers or bodies: what the provider saw while
    polling, so the report can name the real status values."""

    def __init__(self) -> None:
        self.start()
        self.events: list[dict] = []

    def start(self) -> None:
        self.started = time.monotonic()

    def elapsed(self) -> float:
        return round(time.monotonic() - self.started, 1)

    async def on_response(self, response: httpx.Response) -> None:
        # Logged before the body is read: an answer whose body then fails to arrive (a paid
        # 200) must still show in the log.
        event: dict = {
            "t": self.elapsed(),
            "method": response.request.method,
            "path": urlsplit(str(response.request.url)).path,
            "http": response.status_code,
        }
        self.events.append(event)
        if "/v1/media/" in event["path"]:
            return
        try:
            await response.aread()
            body = response.json()
        except Exception:
            event["body_unread"] = True
            return
        if isinstance(body, dict):
            for field in ("id", "status", "progress"):
                if field in body:
                    event[field] = body[field]
            error = body.get("error")
            if isinstance(error, dict):
                event["error_code"] = error.get("code")


def load_image(path: Path) -> InputImage:
    """Typed from the bytes, not the extension; anything but PNG, JPEG or WEBP stops here,
    before a paid call."""
    data = path.read_bytes()
    mime = sniff_image_mime(data)
    if mime == "application/octet-stream":
        sys.exit(f"{path} is not a PNG, JPEG or WEBP image")
    return InputImage(data=data, mime=mime)


def load_prompt(path: Path) -> str:
    prompt = path.read_text().strip()
    if not prompt:
        sys.exit(f"the prompt file {path} is empty")
    return prompt


def provider(recorder: Recorder, video_timeout: float | None = None) -> Muse2ApiProvider:
    base, key = gateway()
    extra = {} if video_timeout is None else {"muse2api_video_timeout_seconds": video_timeout}
    settings = OutfitSettings(muse2api_base_url=base, muse2api_api_key=SecretStr(key), **extra)
    http = httpx.AsyncClient(event_hooks={"response": [recorder.on_response]})
    return Muse2ApiProvider.from_settings(settings, http)


def ffprobe(path: Path) -> dict:
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-of", "json", "-show_streams", "-show_format", str(path)],
        capture_output=True,
        check=True,
    )
    body = json.loads(result.stdout)
    keep = (
        "codec_type", "codec_name", "profile", "width", "height", "pix_fmt", "r_frame_rate",
        "avg_frame_rate", "nb_frames", "duration", "bit_rate", "sample_rate", "channels",
        "channel_layout",
    )  # fmt: skip
    fmt = body.get("format", {})
    return {
        "format": {k: fmt.get(k) for k in ("format_name", "duration", "size", "bit_rate")},
        "streams": [{k: s[k] for k in keep if k in s} for s in body.get("streams", [])],
    }


def write_log(out: Path, kind: str, log: dict) -> None:
    (out / f"{kind}-log.json").write_text(json.dumps(log, indent=2) + "\n")
    print(json.dumps(log, indent=2))


def error_text(exc: BaseException) -> str:
    if isinstance(exc, (KeyboardInterrupt, asyncio.CancelledError)):
        return "interrupted"
    return f"{type(exc).__name__}: {exc}"


async def image(args: argparse.Namespace) -> None:
    prompt = load_prompt(args.prompt_file)
    inputs = [load_image(i) for i in args.images]
    recorder = Recorder()
    p = provider(recorder)
    recorder.start()
    log: dict = {"inputs": [str(i) for i in args.images], "size": args.size}
    try:
        media = await run_image(p, inputs, prompt, args.size)
        target = args.out / f"image{mimetypes.guess_extension(media.mime) or '.bin'}"
        target.write_bytes(media.data)
        log.update(output=str(target), mime=media.mime, width=media.width, height=media.height)
    except BaseException as exc:
        log["error"] = error_text(exc)
        raise
    finally:
        log["seconds"] = recorder.elapsed()
        log["answers"] = recorder.events
        await p.aclose()
        write_log(args.out, "image", log)


async def video(args: argparse.Namespace) -> None:
    prompt = load_prompt(args.prompt_file)
    first_frame = load_image(args.frame)
    recorder = Recorder()
    p = provider(recorder, args.video_timeout)
    recorder.start()
    log: dict = {"frame": str(args.frame), "seconds_asked": args.seconds, "size": args.size}

    async def progress(fraction: float) -> None:
        print(f"  {recorder.elapsed():6.0f}s progress {fraction:.2f}", flush=True)

    try:
        media = await run_video(p, first_frame, prompt, args.seconds, args.size, progress)
        target = args.out / f"video{mimetypes.guess_extension(media.mime) or '.bin'}"
        target.write_bytes(media.data)
        log.update(
            output=str(target),
            mime=media.mime,
            bytes=len(media.data),
            measured={
                "width": media.width,
                "height": media.height,
                "duration": media.duration,
                "fps": media.fps,
            },
            ffprobe=ffprobe(target),
        )
    except BaseException as exc:
        log["error"] = error_text(exc)
        # The video may be paid for and still finishing: running the command again pays
        # for a second one.
        ids = [e["id"] for e in recorder.events if e.get("path") == "/v1/videos" and "id" in e]
        if ids:
            print(
                f"task {ids[0]} may still finish on the gateway: check GET /v1/videos/{ids[0]} "
                "before running this again",
                file=sys.stderr,
            )
        elif not any(e.get("path") == "/v1/videos" for e in recorder.events):
            print(
                "the submit got no answer, but a task may exist: check muse2api's tasks "
                "before running this again",
                file=sys.stderr,
            )
        raise
    finally:
        log["seconds"] = recorder.elapsed()
        log["answers"] = recorder.events
        log["statuses_seen"] = list(
            dict.fromkeys(e["status"] for e in recorder.events if "status" in e)
        )
        await p.aclose()
        write_log(args.out, "video", log)


def frame(args: argparse.Namespace) -> None:
    args.out.parent.mkdir(parents=True, exist_ok=True)
    taken = run_frame(args.video, args.at, args.out)
    print(json.dumps({"output": str(args.out), "asked": args.at, "frame_time": taken}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("image", "video"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--prompt-file", type=Path, required=True)
        cmd.add_argument("--out", type=Path, required=True, help="folder for the result and log")
        cmd.add_argument("--size", default="720x1280")
    sub.choices["image"].add_argument("images", type=Path, nargs="+")
    clip = sub.choices["video"]
    clip.add_argument("frame", type=Path)
    clip.add_argument("--seconds", type=int, default=8)
    clip.add_argument(
        "--video-timeout",
        type=float,
        default=None,
        help="overall video deadline in seconds, below the job lease "
        "(default MUSE2API_VIDEO_TIMEOUT_SECONDS or 1200)",
    )
    cut = sub.add_parser("frame")
    cut.add_argument("video", type=Path)
    cut.add_argument("--at", type=float, required=True)
    cut.add_argument("--out", type=Path, required=True, help="PNG file to write")
    args = parser.parse_args()
    if args.command == "frame":
        frame(args)
        return
    args.out.mkdir(parents=True, exist_ok=True)
    asyncio.run(image(args) if args.command == "image" else video(args))


if __name__ == "__main__":
    main()
