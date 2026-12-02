"""Step 6: the dubbed track.

Every clip is sped (or slowed) by its stretch ratio and placed at its segment's start;
the clips are mixed into one voice track; the background music is ducked under it; over
a sung segment the original vocals are laid back in, and nothing ducks the music there;
each clip is first brought to the level of the original actor's voice over the same span
(a shouted line is dubbed loud, a whispered one soft); the music is set so the voice sits
just under it (loud music would bury the voice once the track is normalised); the result
is loudness-normalised in two passes to the configured target. The output must be as long
as the video, because a track that is not would drift against the picture.

This module takes a script and clips and produces audio. It never writes or changes
text, so it must not reach an agent.
"""

import hashlib
import json
import re
import shutil
import tempfile
from pathlib import Path

import numpy as np
from temporalio import activity
from temporalio.exceptions import ApplicationError

from localization.activities.ffmpeg import probe_duration_ms, run_blocking, run_ffmpeg
from localization.activities.script_document import read_script
from localization.contracts import (
    DubbedAudio,
    DubSegmentsDocument,
    IngestResult,
    LocalizationInput,
    LocalizedScriptRef,
    MixLevels,
)
from localization.observability.tracing import tag_session
from localization.providers.errors import PermanentProviderError
from localization.storage.object_store import (
    ArtifactMissingError,
    ObjectStore,
    require_work_key,
    work_key_for,
)

SAMPLE_RATE = 44100
# The track and the video may differ by this much and no more.
LENGTH_TOLERANCE_MS = 50
LOUDNORM_LRA = 11

# Music drops under the voice: heavy compression keyed on the voice track.
DUCK = "threshold=0.03:ratio=10:attack=20:release=300"
# The music is set so the dubbed voice sits this far under the ducked music, measured
# before the final loudness pass (which lifts both by the same amount). A video whose
# music is loud would otherwise bury the voice, because that pass holds the sum constant.
VOICE_UNDER_MUSIC_DB = -0.5
BALANCE_TOLERANCE_DB = 0.1
BALANCE_ROUNDS = 6
MAX_MUSIC_GAIN_DB = 24.0
# A remix that reuses a full mix's levels holds its peaks this far under the true-peak
# target: its limiter holds sample peaks, and the true peak can sit a little above them.
REUSED_PEAK_MARGIN_DB = 1.0
# The original vocals of a sung segment fade in and out over this long at its edges.
KEEP_FADE_S = 0.06
# Sung spans this close together are one song: the original vocals play straight through
# the gap instead of dropping out and fading back in, unless a dubbed line starts there.
KEEP_JOIN_MS = 1500
# The original vocals play everywhere except under a dubbed line, from this long before it
# starts to this long after the later of its voice's end and the line's end: between
# lines, and over lines left blank or sung, the source sounds as it was (a song stays
# whole, a cheer or a laugh stays), and no tail of the replaced speech is heard.
DUBBED_CLEAR_MS = 250
# Each dubbed line is lifted or lowered to the level of the original voice over the span
# it is placed on, so the original under it (at `under`) sits the same distance beneath
# every line, and a song kept at full level does not drag the dub down when the track is
# normalised. Within this many dB, so a line over near-silence is not blown up.
MATCH_MAX_GAIN_DB = 12.0
MATCH_RATE = 16000
# A level is the power of the 50 ms frames within 20 dB of the loudest one: the speech,
# not the pauses between words. Under -60 dB a span is silent and has no level.
MATCH_FRAME = MATCH_RATE // 20
MATCH_RANGE_DB = 20.0
MATCH_SILENT_DB = -60.0
# A dubbed line that would be done before the actor is (a pause after a name, a word
# drawn out) has the pauses it already has lengthened, so its phrases come where the
# actor's do and it ends with them, never past the line's end; the voice itself is not
# slowed. Speech is any 20 ms frame within 30 dB of the loudest; the original pauses
# from 250 ms, the dub (which pauses briefly at commas) from 120 ms. Less than 150 ms
# to gain is left as it is.
FIT_FRAME_MS = 20
FIT_RANGE_DB = 30.0
FIT_ORIGINAL_GAP_MS = 250
FIT_DUB_GAP_MS = 120
FIT_MIN_SLACK_MS = 150
# A fitted line keeps this much of the silence after its last word.
FIT_TAIL_MS = 80
# How much longer one pause may grow: where the actor pauses as often as the dub (a pause
# they really take), and where the time is only shared out (an actor speaking slowly or
# straight through, whom long silences would not follow).
FIT_MAX_MATCHED_MS = 1500
FIT_MAX_SHARED_MS = 400

_JSON_RE = re.compile(r"\{[^{}]*\}", re.DOTALL)


def join_kept(
    kept: list[tuple[int, int]], placements: list[tuple[int, float]]
) -> list[tuple[int, int]]:
    """`kept` (start and end in ms) with the spans of one song joined across short gaps
    where no dubbed line (`placements`: start in ms, stretch) starts."""
    starts = [start for start, _ in placements]
    joined: list[tuple[int, int]] = []
    for start, end in sorted(kept):
        if joined:
            last_start, last_end = joined[-1]
            gap_free = not any(last_end <= s < start for s in starts)
            if start - last_end <= KEEP_JOIN_MS and gap_free:
                joined[-1] = (last_start, max(last_end, end))
                continue
        joined.append((start, end))
    return joined


def between_dubbed(dubbed: list[tuple[int, int]], duration_ms: int) -> list[tuple[int, int]]:
    """The spans (start and end in ms) of a `duration_ms` track outside every dubbed span
    widened by `DUBBED_CLEAR_MS` on both sides."""
    kept: list[tuple[int, int]] = []
    at = 0
    for start, end in sorted(dubbed):
        start, end = max(0, start - DUBBED_CLEAR_MS), min(duration_ms, end + DUBBED_CLEAR_MS)
        if start > at:
            kept.append((at, start))
        at = max(at, end)
    if at < duration_ms:
        kept.append((at, duration_ms))
    return kept


def _kept_vocals(source: str, kept: list[tuple[int, int]], seconds: float) -> list[str]:
    """Filters that lay the original vocals (the stream labelled `source`) back in over
    each span of `kept` (start and end in ms), faded at both edges, as one track
    labelled `[keep]`."""
    lines = [f"{source}asplit={len(kept)}" + "".join(f"[o{i}]" for i in range(len(kept)))]
    for i, (start_ms, end_ms) in enumerate(kept):
        length = (end_ms - start_ms) / 1000
        fade = min(KEEP_FADE_S, length / 2)
        lines.append(
            f"[o{i}]atrim=start={start_ms / 1000:.3f}:end={end_ms / 1000:.3f},"
            f"asetpts=PTS-STARTPTS,afade=t=in:d={fade:.3f},"
            f"afade=t=out:st={length - fade:.3f}:d={fade:.3f},adelay={start_ms}:all=1[k{i}]"
        )
    lines.append(
        "".join(f"[k{i}]" for i in range(len(kept)))
        + f"amix=inputs={len(kept)}:normalize=0:duration=longest,"
        f"apad=whole_dur={seconds:.3f}[keep]"
    )
    return lines


def speech_level_db(samples: np.ndarray) -> float | None:
    """The level (dB) of the speech in mono `samples` at `MATCH_RATE`, or None when they
    are silent or shorter than a frame."""
    if len(samples) < MATCH_FRAME:
        return None
    frames = samples[: len(samples) // MATCH_FRAME * MATCH_FRAME].reshape(-1, MATCH_FRAME)
    power = (frames.astype(np.float64) ** 2).mean(axis=1) + 1e-12
    db = 10 * np.log10(power)
    if db.max() < MATCH_SILENT_DB:
        return None
    return float(10 * np.log10(power[db > db.max() - MATCH_RANGE_DB].mean()))


def match_gains(original: list[float | None], dubbed: list[float | None]) -> list[float]:
    """The gain (dB) for each dubbed line: what brings its level to the original's, held
    within `MATCH_MAX_GAIN_DB`. A line either side of which has no level (silent under
    the original, or a silent clip) takes the median gain of the others, so it is not
    left at a level of its own; 0 when no line has one."""
    found = [
        o - d for o, d in zip(original, dubbed, strict=True) if o is not None and d is not None
    ]
    fallback = float(np.median(found)) if found else 0.0
    gains = [
        o - d if o is not None and d is not None else fallback
        for o, d in zip(original, dubbed, strict=True)
    ]
    return [max(-MATCH_MAX_GAIN_DB, min(MATCH_MAX_GAIN_DB, g)) for g in gains]


def _mono(path: Path) -> np.ndarray:
    result = run_ffmpeg(["-i", str(path), "-ac", "1", "-ar", str(MATCH_RATE), "-f", "f32le", "-"])
    return np.frombuffer(result.stdout, dtype=np.float32)


def speech_runs(samples: np.ndarray, min_gap_ms: int) -> list[tuple[int, int]]:
    """The spans (start and end in ms) of speech in mono `samples` at `MATCH_RATE`: frames
    within `FIT_RANGE_DB` of the loudest, joined across pauses shorter than `min_gap_ms`.
    Empty when they are silent."""
    n = MATCH_RATE * FIT_FRAME_MS // 1000
    if len(samples) < n:
        return []
    frames = samples[: len(samples) // n * n].reshape(-1, n).astype(np.float64)
    db = 10 * np.log10((frames**2).mean(axis=1) + 1e-12)
    if db.max() < MATCH_SILENT_DB:
        return []
    runs: list[tuple[int, int]] = []
    for index in np.flatnonzero(db > db.max() - FIT_RANGE_DB):
        start, end = int(index) * FIT_FRAME_MS, (int(index) + 1) * FIT_FRAME_MS
        if runs and start - runs[-1][1] < min_gap_ms:
            runs[-1] = (runs[-1][0], end)
        else:
            runs.append((start, end))
    return runs


def pause_plan(
    dubbed: list[tuple[int, int]],
    original: list[tuple[int, int]],
    clip_ms: int,
    slot_ms: int,
) -> list[int]:
    """The silence (ms) to add in each pause of a dubbed line (`dubbed`: its phrases, in
    ms from its start; `clip_ms` long) so it keeps time with the actor (`original`: their
    phrases, in ms from the line's start) and still ends within `slot_ms`. With as many
    phrases as the actor, each phrase starts where theirs does; otherwise the time it is
    short of their end is shared out in proportion to its pauses. A pause grows by at most
    `FIT_MAX_MATCHED_MS` or `FIT_MAX_SHARED_MS` in those cases. A fitted line keeps only
    `FIT_TAIL_MS` of the silence after its last word."""
    gaps = [b[0] - a[1] for a, b in zip(dubbed, dubbed[1:], strict=False)]
    if not gaps or not original:
        return []
    kept_ms = min(clip_ms, dubbed[-1][1] + FIT_TAIL_MS)
    slack = min(min(original[-1][1], slot_ms) - dubbed[-1][1], slot_ms - kept_ms)
    if slack < FIT_MIN_SLACK_MS:
        return [0] * len(gaps)
    if len(original) == len(dubbed):
        shifts, held = [], 0
        for phrase, theirs in zip(dubbed[1:], original[1:], strict=True):
            held = min(slack, held + FIT_MAX_MATCHED_MS, max(held, theirs[0] - phrase[0]))
            shifts.append(held)
        return [b - a for a, b in zip([0, *shifts], shifts, strict=False)]
    total = sum(gaps)
    extra = [slack * g // total for g in gaps]
    extra[-1] += slack - sum(extra)
    return [min(e, FIT_MAX_SHARED_MS) for e in extra]


def _pad_pauses(clip: Path, out: Path, phrases: list[tuple[int, int]], extra: list[int]) -> None:
    """`clip` cut in the middle of each pause between `phrases`, with `extra` ms of
    silence added at each cut and `FIT_TAIL_MS` kept after its last word, written to
    `out`."""
    cuts = [(a[1] + b[0]) // 2 for a, b in zip(phrases, phrases[1:], strict=False)]
    bounds = [0, *cuts, phrases[-1][1] + FIT_TAIL_MS]
    lines = [f"[0:a]asplit={len(bounds) - 1}" + "".join(f"[s{i}]" for i in range(len(bounds) - 1))]
    for i, (start, end) in enumerate(zip(bounds, bounds[1:], strict=False)):
        trim = f"atrim=start={start / 1000:.3f}:end={end / 1000:.3f}"
        pad = f",apad=pad_dur={extra[i] / 1000:.3f}" if i < len(extra) and extra[i] else ""
        lines.append(f"[s{i}]{trim},asetpts=PTS-STARTPTS{pad}[p{i}]")
    pieces = "".join(f"[p{i}]" for i in range(len(bounds) - 1))
    lines.append(f"{pieces}concat=n={len(bounds) - 1}:v=0:a=1[out]")
    run_ffmpeg(["-i", str(clip), "-filter_complex", ";".join(lines), "-map", "[out]", str(out)])


def fit_pauses(
    original_track: np.ndarray,
    clips: list[Path],
    placements: list[tuple[int, float]],
    ends: list[int],
    work: Path,
) -> list[Path]:
    """`clips`, each one that is not sped up given longer pauses (`pause_plan`) to keep
    time with the original vocals (`original_track`, mono at `MATCH_RATE`) over its line,
    which ends at `ends` (ms)."""
    per_ms = MATCH_RATE // 1000
    fitted = []
    for index, (clip, (start_ms, ratio), end_ms) in enumerate(
        zip(clips, placements, ends, strict=True)
    ):
        if ratio > 1.0 or end_ms <= start_ms:
            fitted.append(clip)
            continue
        voice = _mono(clip)
        phrases = speech_runs(voice, FIT_DUB_GAP_MS)
        theirs = speech_runs(
            original_track[start_ms * per_ms : end_ms * per_ms], FIT_ORIGINAL_GAP_MS
        )
        extra = pause_plan(phrases, theirs, len(voice) // per_ms, end_ms - start_ms)
        if not any(extra):
            fitted.append(clip)
            continue
        out = work / f"fitted-{index}.wav"
        _pad_pauses(clip, out, phrases, extra)
        fitted.append(out)
    return fitted


def voice_gains(
    vocals: Path | np.ndarray, clips: list[Path], placements: list[tuple[int, float]]
) -> list[float]:
    """The gain of each clip that matches it to the original vocals (a file, or already
    mono at `MATCH_RATE`) over the span it is placed on (its start, for its length once
    stretched)."""
    original_track = _mono(vocals) if isinstance(vocals, Path) else vocals
    per_ms = MATCH_RATE // 1000
    original, dubbed = [], []
    for clip, (start_ms, ratio) in zip(clips, placements, strict=True):
        voice = _mono(clip)
        start = start_ms * per_ms
        span = original_track[start : start + int(len(voice) / ratio)]
        original.append(speech_level_db(span))
        dubbed.append(speech_level_db(voice))
    return match_gains(original, dubbed)


def _voice_lines(
    placements: list[tuple[int, float]],
    fmt: str,
    seconds: float,
    gains: list[float] | None = None,
) -> list[str]:
    """One line per clip (stretched, set to its gain, delayed to its start) and their mix
    as `[voice]`, padded to the video's length: the ducker ends when its control input
    does, and a track that ended with the last line would cut the music off there."""
    lines = []
    labels = []
    for index, (start_ms, ratio) in enumerate(placements, start=1):
        labels.append(f"[v{index}]")
        gain = f"volume={gains[index - 1]:.3f}dB," if gains else ""
        lines.append(f"[{index}:a]{fmt},{gain}atempo={ratio:.6f},adelay={start_ms}:all=1[v{index}]")
    lines.append(
        f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:duration=longest,"
        f"apad=whole_dur={seconds:.3f}[voice]"
    )
    return lines


def build_filter_graph(
    placements: list[tuple[int, float]],
    duration_ms: int,
    kept: list[tuple[int, int]] | None = None,
    under: float = 0.0,
    music_gain_db: float = 0.0,
    gains: list[float] | None = None,
) -> str:
    """The ffmpeg filter graph. Input 0 is the music; inputs 1.. are the clips, in
    the order of `placements` (start in ms, stretch ratio); the input after them is the
    original vocals when `kept` names spans (start and end in ms) where they are kept.
    Those spans are not in the voice that ducks the music. When `under` is above 0 the
    same vocals also run quietly (at that fraction of their level) under the dubbed
    voice everywhere else: not in the voice that ducks the music, and silent over the
    kept spans, where they already play in full. Pure, so the arithmetic of
    where each clip goes can be tested without ffmpeg. `music_gain_db` lifts or lowers the
    music before it is ducked; `gains` (dB, one per clip) sets each clip's level."""
    seconds = duration_ms / 1000
    fmt = f"aformat=sample_rates={SAMPLE_RATE}:channel_layouts=stereo"
    kept = join_kept([(a, b) for a, b in kept or [] if b > a], placements)
    gain = f"volume={music_gain_db:.3f}dB," if music_gain_db else ""
    lines = [f"[0:a]{fmt},{gain}apad=whole_dur={seconds:.3f},atrim=end={seconds:.3f}[bgm]"]
    vocals = len(placements) + 1
    if kept and under > 0:
        lines.append(f"[{vocals}:a]{fmt},asplit=2[vk][vu]")
        kept_source, under_source = "[vk]", "[vu]"
    else:
        kept_source = under_source = f"[{vocals}:a]{fmt},"
    if kept:
        lines += _kept_vocals(kept_source, kept, seconds)
    if under > 0:
        quiet = f"{under_source}volume={under:.4f}"
        for start_ms, end_ms in kept:
            quiet += f",volume=0:enable='between(t,{start_ms / 1000:.3f},{end_ms / 1000:.3f})'"
        lines.append(f"{quiet}[under]")
    extras = ("[keep]" if kept else "") + ("[under]" if under > 0 else "")
    voices = 2 + bool(kept) + (under > 0)
    if placements:
        lines += _voice_lines(placements, fmt, seconds, gains)
        lines.append("[voice]asplit=2[vkey][vmix]")
        lines.append(f"[bgm][vkey]sidechaincompress={DUCK}[ducked]")
        # Trimmed, because a line that still overflows at the largest stretch (and is
        # marked `overflow_unresolved`) must lose its tail at the end of the video, not
        # fail the run after the speech is paid for.
        lines.append(
            f"[ducked][vmix]{extras}amix=inputs={voices}:normalize=0:duration=longest,"
            f"atrim=end={seconds:.3f}[mix]"
        )
    elif extras:
        lines.append(
            f"[bgm]{extras}amix=inputs={voices - 1}:normalize=0:duration=longest,"
            f"atrim=end={seconds:.3f}[mix]"
        )
    else:
        lines.append("[bgm]anull[mix]")
    return ";\n".join(lines)


def _loudnorm(target: float, peak: float) -> str:
    return f"loudnorm=I={target}:TP={peak}:LRA={LOUDNORM_LRA}"


def parse_loudnorm(stderr: bytes) -> dict[str, str]:
    """The measurement block loudnorm prints at the end of a first pass."""
    blocks = _JSON_RE.findall(stderr.decode(errors="replace"))
    for block in reversed(blocks):
        try:
            data = json.loads(block)
        except ValueError:
            continue
        if isinstance(data, dict) and "input_i" in data:
            return {k: str(v) for k, v in data.items()}
    raise PermanentProviderError("ffmpeg: loudnorm did not report a measurement")


def measure_loudness(path: Path, target: float, peak: float) -> dict[str, str]:
    result = run_ffmpeg(
        ["-i", str(path), "-af", f"{_loudnorm(target, peak)}:print_format=json", "-f", "null", "-"],
        loglevel="info",
    )
    return parse_loudnorm(result.stderr)


_INTEGRATED_RE = re.compile(rb"Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+|-?inf) LUFS")


def _integrated_lufs(path: Path) -> float | None:
    """Integrated loudness of a track, or None when it is silent."""
    result = run_ffmpeg(["-i", str(path), "-af", "ebur128", "-f", "null", "-"], loglevel="info")
    found = _INTEGRATED_RE.findall(result.stderr)
    if not found:
        raise PermanentProviderError("ffmpeg: ebur128 did not report a loudness")
    value = float(found[-1])
    return value if value > -70 else None


def _stems_graph(
    placements: list[tuple[int, float]],
    duration_ms: int,
    gain_db: float,
    gains: list[float] | None = None,
) -> str:
    """The voice track (each clip at its `gains`) and the ducked music, each as its own
    output, with the music lifted by `gain_db` first."""
    seconds = duration_ms / 1000
    fmt = f"aformat=sample_rates={SAMPLE_RATE}:channel_layouts=stereo"
    gain = f"volume={gain_db:.3f}dB," if gain_db else ""
    return ";\n".join(
        [
            f"[0:a]{fmt},{gain}apad=whole_dur={seconds:.3f},atrim=end={seconds:.3f}[bgm]",
            *_voice_lines(placements, fmt, seconds, gains),
            "[voice]asplit=2[vkey][vout]",
            f"[bgm][vkey]sidechaincompress={DUCK}[dout]",
        ]
    )


def balance_music_gain(
    *,
    bgm: Path,
    clips: list[Path],
    placements: list[tuple[int, float]],
    duration_ms: int,
    work: Path,
    gains: list[float] | None = None,
) -> float:
    """The gain (dB) to give the music so the dubbed voice sits `VOICE_UNDER_MUSIC_DB`
    under the music as it is heard while the voice speaks. Ducking is not linear in the
    music's level, so this closes in on it in a few rounds. 0 when nothing is spoken or
    either track is silent."""
    if not placements:
        return 0.0
    inputs: list[str] = []
    for path in [bgm, *clips]:
        inputs += ["-i", str(path)]
    graph = work / "balance-graph.txt"
    voice_wav, music_wav = work / "balance-voice.wav", work / "balance-music.wav"
    gain = 0.0
    for _ in range(BALANCE_ROUNDS):
        graph.write_text(_stems_graph(placements, duration_ms, gain, gains))
        run_ffmpeg(
            [
                *inputs,
                "-filter_complex_script", str(graph),
                "-map", "[vout]", "-c:a", "pcm_f32le", str(voice_wav),
                "-map", "[dout]", "-c:a", "pcm_f32le", str(music_wav),
            ]
        )  # fmt: skip
        voice, music = _integrated_lufs(voice_wav), _integrated_lufs(music_wav)
        if voice is None or music is None:
            return 0.0
        error = (voice - music) - VOICE_UNDER_MUSIC_DB
        if abs(error) <= BALANCE_TOLERANCE_DB:
            break
        # Voice too far under the music (error < 0): the music comes down.
        gain = max(-MAX_MUSIC_GAIN_DB, min(MAX_MUSIC_GAIN_DB, gain + error))
    return gain


def music_gain_db(balance_db: float, offset_db: float) -> float:
    """The gain the music gets: what the balance sets, moved by the collection's offset,
    held within the same bounds as the balance itself."""
    return max(-MAX_MUSIC_GAIN_DB, min(MAX_MUSIC_GAIN_DB, balance_db + offset_db))


def render(
    *,
    bgm: Path,
    clips: list[Path],
    placements: list[tuple[int, float]],
    duration_ms: int,
    out: Path,
    work: Path,
    target: float,
    peak: float,
    allow_silence: bool = False,
    vocals: Path | None = None,
    kept: list[tuple[int, int]] | None = None,
    under: float = 0.0,
    music_offset_db: float = 0.0,
    levels: MixLevels | None = None,
    ends: list[int] | None = None,
) -> MixLevels:
    """`vocals` is the original vocals, laid back in everywhere but under the dubbed lines
    (`between_dubbed`; `kept` is then only checked) and, when `under` is above 0, quietly
    under the dubbed voice.
    `music_offset_db` (the collection's setting) moves the music from where the
    balance puts it, also when nothing is spoken and the balance gives 0.

    Returns the levels the mix was made with. Given `levels` from an earlier full mix of
    the same project, the music is set and the loudness reached as that mix did, without
    measuring the track again: a remix that changes a line or two is a single pass. Levels
    measured before the lines were matched to the original vocals (or with them matched,
    when there are no vocals now) do not fit this mix and are measured again.

    With `vocals`, each clip is matched to their level over its span (`voice_gains`), and
    given `ends` (where each clip's line ends, ms), its pauses are lengthened to keep time
    with them (`fit_pauses`)."""
    if kept and vocals is None:
        raise ValueError("kept spans need the original vocals")
    if vocals is None:
        under = 0.0
    gains = None
    if vocals is not None and clips:
        track = _mono(vocals)
        if ends is not None:
            clips = fit_pauses(track, clips, placements, ends, work)
        gains = voice_gains(track, clips, placements)
    if vocals is not None:
        # The clips as placed (after any pause fitting) cover their line at least.
        spoken = [
            (start, max(end, start + round(probe_duration_ms(clip) / stretch)))
            for clip, (start, stretch), end in zip(
                clips, placements, ends or [s for s, _ in placements], strict=True
            )
        ]
        kept = between_dubbed(spoken, duration_ms)
    if levels is not None and (
        levels.voice_matched != (gains is not None)
        or levels.original_between_lines != (vocals is not None)
    ):
        levels = None
    balance = (
        levels.music_balance_db
        if levels is not None
        else balance_music_gain(
            bgm=bgm,
            clips=clips,
            placements=placements,
            duration_ms=duration_ms,
            work=work,
            gains=gains,
        )
    )
    music_gain = music_gain_db(balance, music_offset_db)
    matched = gains is not None
    graph = work / "graph.txt"
    graph.write_text(build_filter_graph(placements, duration_ms, kept, under, music_gain, gains))
    mixed = work / "mix.wav"
    inputs: list[str] = []
    for path in [bgm, *clips, *([vocals] if vocals is not None else [])]:
        inputs += ["-i", str(path)]
    run_ffmpeg(
        [
            *inputs,
            "-filter_complex_script",
            str(graph),
            "-map",
            "[mix]",
            "-c:a",
            "pcm_f32le",
            str(mixed),
        ]
    )
    if levels is not None and levels.loudness_gain_db is not None:
        limit = 10 ** ((peak - REUSED_PEAK_MARGIN_DB) / 20)
        reuse = (
            f"volume={levels.loudness_gain_db:.3f}dB,"
            f"alimiter=limit={limit:.4f}:level=false:latency=true"
        )
        run_ffmpeg(
            ["-i", str(mixed), "-af", reuse, "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", str(out)]
        )
        return levels
    measured = measure_loudness(mixed, target, peak)
    if measured["input_i"] in ("-inf", "inf") or measured["input_thresh"] in ("-inf", "inf"):
        if allow_silence:
            run_ffmpeg(["-i", str(mixed), "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", str(out)])
            return MixLevels(
                music_balance_db=balance,
                loudness_gain_db=None,
                voice_matched=matched,
                original_between_lines=vocals is not None,
            )
        raise ApplicationError("the mixed track is silent", type="SilentAudio", non_retryable=True)
    normalise = (
        f"{_loudnorm(target, peak)}:measured_I={measured['input_i']}"
        f":measured_TP={measured['input_tp']}:measured_LRA={measured['input_lra']}"
        f":measured_thresh={measured['input_thresh']}:offset={measured['target_offset']}"
        ":linear=true"
    )
    run_ffmpeg(
        ["-i", str(mixed), "-af", normalise, "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", str(out)]
    )
    return MixLevels(
        music_balance_db=balance,
        loudness_gain_db=target - float(measured["input_i"]),
        voice_matched=matched,
        original_between_lines=vocals is not None,
    )


def check_length(path: Path, duration_ms: int) -> None:
    actual = probe_duration_ms(path)
    if abs(actual - duration_ms) > LENGTH_TOLERANCE_MS:
        raise ApplicationError(
            f"the dubbed track is {actual} ms and the video is {duration_ms} ms",
            type="AudioLengthMismatch",
            non_retryable=True,
        )


class AssembleAudioActivity:
    def __init__(
        self,
        store: ObjectStore,
        *,
        loudness_lufs: float,
        true_peak_dbtp: float,
        original_voice_gain: float = 0.0,
    ) -> None:
        self._store = store
        self._under = original_voice_gain
        self._target = loudness_lufs
        self._peak = true_peak_dbtp

    @activity.defn(name="assemble_audio")
    async def assemble_audio(
        self,
        spec: LocalizationInput,
        script: LocalizedScriptRef,
        segments_key: str,
        ingest: IngestResult,
        round: int,
    ) -> DubbedAudio:
        tag_session(spec.aweme_id)
        require_work_key(spec, segments_key)
        require_work_key(spec, ingest.bgm_key)
        # The script is what the track is built from; the segments document says how
        # each clip is fitted. They must be the same version.
        doc = DubSegmentsDocument.model_validate_json(
            self._store.get_bytes(segments_key, produced_by="dub_script")
        )
        script_doc = read_script(self._store, script.script_key, spec, script.version)
        if doc.script_version != script.version:
            raise ApplicationError(
                "the segments document was made for a different script version",
                type="ScriptVersionMismatch",
                non_retryable=True,
            )
        if spec.source_snapshot is not None:
            spoken = {s.id: (s.text_vi, s.status, s.reason) for s in doc.segments}
            captions = {s.id: (s.text_vi, s.status, s.reason) for s in script_doc.segments}
            if doc.aweme_id != spec.aweme_id or spoken != captions:
                raise ApplicationError(
                    "dub provenance differs from script",
                    type="ScriptVersionMismatch",
                    non_retryable=True,
                )
        starts = {s.id: s.start_ms for s in script_doc.segments}
        line_ends = {s.id: s.end_ms for s in script_doc.segments}
        kept = [(s.start_ms, s.end_ms) for s in script_doc.segments if s.keep_original]
        if kept:
            require_work_key(spec, ingest.vocals_key)
        out_key = work_key_for(spec, round, "dubbed.wav")
        root = Path(tempfile.mkdtemp(prefix="assemble-"))
        try:
            offset = spec.collection.bgm_offset_db if spec.collection else None
            digest, levels = await run_blocking(
                self._build, root, doc, starts, ingest, out_key, kept, offset or 0.0, line_ends
            )
        finally:
            shutil.rmtree(root, ignore_errors=True)
        return DubbedAudio(
            audio_key=out_key,
            audio_sha256=digest,
            script_key=script.script_key,
            script_version=script.version,
            segments_key=segments_key,
            levels=levels,
        )

    def _build(
        self,
        root: Path,
        doc: DubSegmentsDocument,
        starts: dict[int, int],
        ingest: IngestResult,
        out_key: str,
        kept: list[tuple[int, int]] | None = None,
        music_offset_db: float = 0.0,
        line_ends: dict[int, int] | None = None,
    ) -> tuple[str, MixLevels]:
        bgm = root / "bgm.wav"
        omitted = any(s.status == "unresolved" for s in doc.segments)
        try:
            self._store.download_file(ingest.bgm_key, bgm, produced_by="ingest")
        except ArtifactMissingError:
            if not omitted:
                raise
            run_ffmpeg(
                [
                    "-f",
                    "lavfi",
                    "-i",
                    f"anullsrc=r={SAMPLE_RATE}:cl=stereo",
                    "-t",
                    f"{ingest.duration_ms / 1000:.3f}",
                    "-c:a",
                    "pcm_s16le",
                    str(bgm),
                ]
            )
        clips: list[Path] = []
        placements: list[tuple[int, float]] = []
        ends: list[int] = []
        fetched: dict[str, Path] = {}
        for seg in doc.segments:
            if seg.tts_key is None:
                # Omitted, or sung: nothing is spoken over it.
                continue
            path = fetched.get(seg.tts_key)
            if path is None:
                path = root / f"clip-{len(fetched)}.wav"
                self._store.download_file(seg.tts_key, path, produced_by="synthesize")
                fetched[seg.tts_key] = path
            clips.append(path)
            placements.append((starts[seg.id], seg.stretch_ratio))
            if line_ends is not None:
                ends.append(line_ends[seg.id])
        # Always fetched: every line is matched to their level, besides the sung spans and
        # the quiet layer under the dub.
        vocals: Path | None = root / "vocals.wav"
        try:
            self._store.download_file(ingest.vocals_key, vocals, produced_by="ingest")
        except ArtifactMissingError:
            # Only the sung spans cannot do without them; matching and the quiet layer can.
            if kept:
                raise
            vocals = None
        out = root / "dubbed.wav"
        levels = render(
            bgm=bgm,
            clips=clips,
            placements=placements,
            duration_ms=ingest.duration_ms,
            out=out,
            work=root,
            target=self._target,
            peak=self._peak,
            allow_silence=bool(doc.segments)
            and all(s.status == "unresolved" for s in doc.segments),
            vocals=vocals,
            kept=kept,
            under=self._under,
            music_offset_db=music_offset_db,
            ends=ends if line_ends is not None else None,
        )
        check_length(out, ingest.duration_ms)
        digest = hashlib.sha256(out.read_bytes()).hexdigest()
        self._store.put_file(out_key, out, content_type="audio/wav")
        return digest, levels
