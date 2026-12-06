"""A collection's render speed: the final MP4 plays faster or slower than the reviewed
project, picture and voice alike (pitch kept), and its SRT follows.

It is a render-time transform only: the review project, its manifest, the Studio HTML and
the mix stay as reviewed, so the review desk and the Studio still play at 1x. The setting is
read live when the final video is rendered, so changing it needs only a new final render.
"""

import re
from pathlib import Path

from localization.review_worker.posters import INPUT_FORMATS

# The `localization` role reads `videos.aweme_id`/`collection_id` and `collections`.
RENDER_SPEED_SQL = """
SELECT c.render_speed_pct
  FROM videos v
  JOIN collections c ON c.id = v.collection_id
 WHERE v.aweme_id = %s
"""

# One atempo stage keeps pitch only within this range; a larger change is chained.
ATEMPO_MIN, ATEMPO_MAX = 0.5, 2.0


def render_speed_pct(conn, aweme: str) -> int | None:
    """The collection's speed in whole percent, or None when it keeps the reviewed speed
    (no collection, no setting, or 100)."""
    row = conn.execute(RENDER_SPEED_SQL, (aweme,)).fetchone()
    pct = row["render_speed_pct"] if row else None
    return None if pct is None or pct == 100 else int(pct)


def atempo_chain(factor: float) -> list[float]:
    """atempo factors whose product is `factor`, each within 0.5..2.0."""
    if factor <= 0:
        raise ValueError("speed factor must be positive")
    chain: list[float] = []
    while factor > ATEMPO_MAX:
        chain.append(ATEMPO_MAX)
        factor /= ATEMPO_MAX
    while factor < ATEMPO_MIN:
        chain.append(ATEMPO_MIN)
        factor /= ATEMPO_MIN
    chain.append(round(factor, 6))
    return chain


def speed_command(ffmpeg: str, src: Path, dst: Path, pct: int, fps: int) -> list[str]:
    """ffmpeg reading only the local MP4 `src` and writing `dst` at `pct`% speed: H.264 and
    AAC, same size, `fps` frames a second, moov atom first."""
    factor = pct / 100
    audio = ",".join(f"atempo={f:g}" for f in atempo_chain(factor))
    return [
        ffmpeg, "-nostdin", "-y", "-v", "error",
        "-protocol_whitelist", "file", "-format_whitelist", INPUT_FORMATS,
        "-i", str(src),
        "-map", "0:v:0", "-map", "0:a:0?",
        "-filter:v", f"setpts=PTS/{factor:g},fps={fps}",
        "-filter:a", audio,
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        str(dst),
    ]  # fmt: skip


TIMESTAMP = re.compile(r"(\d{2,}):(\d{2}):(\d{2}),(\d{3})")
TIMING = re.compile(r"^(\s*)(\d{2,}:\d{2}:\d{2},\d{3})(\s*-->\s*)(\d{2,}:\d{2}:\d{2},\d{3})(.*)$")


def _ms(stamp: str) -> int:
    h, m, s, ms = (int(part) for part in TIMESTAMP.fullmatch(stamp).groups())
    return ((h * 60 + m) * 60 + s) * 1000 + ms


def _stamp(ms: int) -> str:
    h, rest = divmod(ms, 3_600_000)
    m, rest = divmod(rest, 60_000)
    s, ms = divmod(rest, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def rescale_srt(text: str, pct: int, max_ms: int | None = None) -> str:
    """`text` with every cue time divided by `pct`/100 and rounded to the millisecond; no
    time goes past `max_ms` (the sped video's length). Cue text and numbering are kept."""

    def scaled(stamp: str) -> str:
        ms = round(_ms(stamp) * 100 / pct)
        return _stamp(ms if max_ms is None else min(ms, max_ms))

    lines = []
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        match = TIMING.match(body)
        if match:
            lead, start, arrow, end, rest = match.groups()
            line = f"{lead}{scaled(start)}{arrow}{scaled(end)}{rest}" + line[len(body) :]
        lines.append(line)
    return "".join(lines)
