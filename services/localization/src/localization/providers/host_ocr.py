"""The hybrid subtitle reader: RapidOCR on the host reads every frame, and muse2api is asked
only about the frames RapidOCR is unsure of.

Frames reach a reader as the subtitle strip: the detected region with half its height above
and below (`subtitle_band`), so the region fills about the middle half of the strip. As
when its accuracy was measured, only the lines centred inside the region (with a quarter of
its height to spare) are subtitle text, and a frame is sure when every such line scored at
least `min_score`. A frame that is not a strip (no region was found) is always asked.

Measured on 1,589 frames (2026-12-05): 3.1% of frames go to muse2api; 95.8% of frames
match the earlier OpenRouter reading."""

import asyncio
import base64
import re
from collections import Counter
from collections.abc import Sequence

import httpx

from localization.config import Settings
from localization.contracts.source_evidence import SubtitleReading, SubtitleReadings
from localization.providers.errors import PermanentProviderError, TransientProviderError
from localization.providers.vision_chat import MuseChat, muse_chat_from_settings
from localization.providers.vision_ocr import SUBTITLES_PROMPT, read_timestamped

# The region's rows within a strip, with a quarter of the region's height to spare.
REGION_TOP = 0.125
REGION_BOTTOM = 0.875
# A strip is far wider than tall; a whole frame is not.
MAX_STRIP_RATIO = 0.35
# Lines under this score are left out of a sure frame's text (none, at min_score 0.9).
MIN_LINE_SCORE = 0.8
# Frames sent to the host in one request: it reads them one after another.
FRAMES_PER_READ = 256
# Watermarks known to sit inside the subtitle band (Jimeng AI's "即梦片场"), read whole or
# in part, and often in the same box as the subtitle line.
KNOWN_MARKS = re.compile(r"即?梦片场")
# Any other text that starts or ends the lines of this many of a read's frames is a logo,
# not dialogue: one subtitle line stays up a few seconds, a small share of 256 frames.
STATIC_SHARE = 0.3
STATIC_MIN_FRAMES = 10
STATIC_MIN_LEN = 3
STATIC_MAX_LEN = 8


class HostOcr:
    """The host OCR server (scripts/host-ocr-server.py)."""

    def __init__(self, base_url: str, *, timeout_seconds: float, http=None) -> None:
        self._url = base_url.rstrip("/") + "/ocr"
        self._timeout = timeout_seconds
        self._http = http

    async def read(self, frames: Sequence[bytes]) -> list[dict]:
        body = {"images": [base64.b64encode(frame).decode() for frame in frames]}
        try:
            if self._http is not None:
                response = await self._http.post(self._url, json=body, timeout=self._timeout)
            else:
                async with httpx.AsyncClient(timeout=self._timeout) as client:
                    response = await client.post(self._url, json=body)
        except httpx.HTTPError as error:
            # pm2 restarts the server; the activity retries.
            raise TransientProviderError(f"host OCR: {type(error).__name__}") from None
        if response.status_code >= 500:
            raise TransientProviderError(f"host OCR: HTTP {response.status_code}")
        if response.status_code != 200:
            raise PermanentProviderError(f"host OCR: HTTP {response.status_code}")
        try:
            results = response.json()["results"]
        except (ValueError, KeyError, TypeError):
            raise TransientProviderError("host OCR: unreadable answer") from None
        if not isinstance(results, list) or len(results) != len(frames):
            raise TransientProviderError("host OCR: answer does not match the frames")
        return results


def _region_lines(result: dict) -> list[dict] | None:
    """The lines centred in the subtitle region, or None when the frame is not a strip."""
    height, width = result.get("height") or 0, result.get("width") or 0
    if not height or not width or height / width > MAX_STRIP_RATIO:
        return None
    lines = []
    for line in result.get("lines") or ():
        top, bottom = line["box"][1], line["box"][3]
        if REGION_TOP * height <= (top + bottom) / 2 <= REGION_BOTTOM * height:
            lines.append(line)
    return lines


def static_marks(results: Sequence[dict]) -> list[str]:
    """Text that starts or ends the lines of many frames of one read: a logo in the band.
    Longest first, so a longer reading of the same logo is removed whole."""
    starts, ends = Counter(), Counter()
    frames = 0
    for result in results:
        lines = _region_lines(result) or []
        texts = [KNOWN_MARKS.sub("", line["text"]) for line in lines]
        texts = [text for text in texts if text]
        if not texts:
            continue
        frames += 1
        seen_start, seen_end = set(), set()
        for text in texts:
            for n in range(STATIC_MIN_LEN, min(STATIC_MAX_LEN, len(text)) + 1):
                seen_start.add(text[:n])
                seen_end.add(text[-n:])
        starts.update(seen_start)
        ends.update(seen_end)
    need = max(STATIC_MIN_FRAMES, STATIC_SHARE * frames)
    marks = {text for text, count in (starts + ends).items() if count >= need}
    return sorted(marks, key=len, reverse=True)


def clean(text: str, marks: Sequence[str]) -> str:
    text = KNOWN_MARKS.sub("", text)
    for mark in marks:
        if text.startswith(mark):
            text = text[len(mark) :]
        if text.endswith(mark):
            text = text[: -len(mark)]
    return text.strip()


def sure_text(result: dict, min_score: float, marks: Sequence[str] = ()) -> str | None:
    """The subtitle text of one frame RapidOCR read, logos removed, or None when the
    frame must be asked. A line that is only a logo does not make the frame unsure."""
    lines = _region_lines(result)
    if lines is None:
        return None
    kept = [(line, clean(line["text"], marks)) for line in lines]
    kept = [(line, text) for line, text in kept if text]
    if any(line["score"] < min_score for line, _ in kept):
        return None
    return "".join(text for line, text in kept if line["score"] >= MIN_LINE_SCORE)


class HybridSubtitleReader:
    frames_per_read = FRAMES_PER_READ

    def __init__(self, ocr: HostOcr, muse: MuseChat, *, min_score: float) -> None:
        self._ocr = ocr
        self._muse = muse
        self._min_score = min_score

    @property
    def ocr(self) -> HostOcr:
        """Reads whole frames too: lines with their boxes."""
        return self._ocr

    @property
    def model_id(self) -> str:
        return f"hybrid/rapidocr-3.10.0@{self._min_score}/marks-1+{self._muse.model_id}"

    async def read_subtitles(self, samples: list[tuple[int, bytes]]) -> SubtitleReadings:
        if not samples:
            raise ValueError("source reading requires at least one sample")
        results = await self._ocr.read([frame for _, frame in samples])
        marks = static_marks(results)
        texts: dict[int, str] = {}
        unsure: list[tuple[int, bytes]] = []
        for (time_ms, frame), result in zip(samples, results, strict=True):
            text = sure_text(result, self._min_score, marks)
            if text is None:
                unsure.append((time_ms, frame))
            else:
                texts[time_ms] = text
        size = self._muse.frames_per_read
        answers = await asyncio.gather(
            *(
                read_timestamped(self._muse, unsure[i : i + size], SUBTITLES_PROMPT)
                for i in range(0, len(unsure), size)
            )
        )
        for answer in answers:
            for reading in answer.readings:
                texts[reading.time_ms] = reading.text
        return SubtitleReadings(
            readings=tuple(
                SubtitleReading(time_ms=time_ms, text=texts[time_ms]) for time_ms, _ in samples
            )
        )

    @classmethod
    def from_settings(
        cls, settings: Settings, http: httpx.AsyncClient | None = None
    ) -> "HybridSubtitleReader":
        ocr = HostOcr(settings.host_ocr_url, timeout_seconds=settings.host_ocr_timeout_seconds)
        return cls(
            ocr, muse_chat_from_settings(settings, http), min_score=settings.host_ocr_min_score
        )
