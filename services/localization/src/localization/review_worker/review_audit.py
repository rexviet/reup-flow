"""Check a freshly dubbed project before anyone watches it, fix what can be fixed, and note
the rest for the reviewer.

Once per generation, on the first scan that sees it awaiting review, the project's HEAD is
read and:

- the same line said again right after itself (speech recognition hearing a scream as a run
  of 啊啊啊, or one line taken both from the speech and from the on-screen subtitle) keeps
  its first voice; the others lose theirs and the caption stays on screen across them;
- a voice whose speech (not its file's silent tail) runs into the next line's voice moves the
  next line later, when that line still fits where it lands;
- a short line dubbed right against a sung one (the last line of a song, too short for the
  singing check to be asked) is made sung: its voice goes, its caption stays, and the original
  singing plays there;
- sung lines, kept with their original singing, are listed as stretches to listen to, with
  any voiced line inside one; a line said twice with a pause between, and an overlap there was
  no room to fix, are listed with their time;
- two lines next to each other that share a sentence (a stretch with no speech, such as a
  sign read off the screen, filled from its neighbours) are listed for the reviewer to decide,
  not changed;
- a stretch where the original voice is loud but no line is (speech recognition missed a
  lyric or a line) is heard again, and listed with the words heard: with no line there the
  mix drops the original voice, so the song sounds quieter than the source.

The fixes are one new revision (like a cover relayout) and one batch revoice of the lines
whose voice changed. The notes, and the lines whose voice file only outlasts its caption by
silence (which the mismatch count then leaves out), are written to `review_status`. A project
with unsaved Studio edits waits for the next scan; one someone decided on, or rendered, is
never touched.
"""

import array
import asyncio
import io
import json
import logging
import re
import tempfile
import uuid
import wave
from dataclasses import dataclass, field
from datetime import timedelta

import numpy as np

from localization.activities.detect_singing import (
    MIN_SINGING_MS,
    SONG_MIN_LINES,
    SUNG_NEIGHBOUR_MS,
    song_lines,
)
from localization.activities.ffmpeg import run_ffmpeg
from localization.activities.localizer_ports import read_transcript_document
from localization.providers.errors import ProviderError
from localization.review_bridge.models import (
    RevoiceCues,
    kept_original,
    mismatch,
    only_overruns,
)
from localization.review_bridge.repository import Conflict
from localization.review_bridge.visual import capture_visual
from localization.storage.object_store import ArtifactMissingError

log = logging.getLogger("review_worker.review_audit")

OPERATION = "review-audit"

# Two captions this close are one place in the film: the later copy of a line is a repeat.
ADJACENT_MS = 100
# A repeat further apart than this is a new line, not a copy of the one before.
REPEAT_MS = 1500
# A caption kept on screen across the copies it absorbed stays up at most this long.
HOLD_MS = 2500
# Speech running into the next voice by more than this is heard as two voices at once.
OVERLAP_MS = 100
# Where a moved line starts after the speech before it ends.
GAP_MS = 40
# A line is moved at most this far, and its voice may be stretched this much to fit.
MAX_SHIFT_MS = 1000
MAX_STRETCH = 1.15
# Sung lines this close together are one song.
SONG_GAP_MS = 10_000
# A voiced line with sung lines this close on both sides is probably sung itself.
SONG_SANDWICH_MS = 3000
# A sentence this short ("Ừ.", "Hả?") is said again too often to be a copied line.
ECHO_MIN_CHARS = 6
# Envelope window, and the level (of the clip's peak) below which a clip is silent.
WINDOW_MS = 10
SILENT = 0.06
REVOICE_TIMEOUT = timedelta(minutes=20)
# The original voice with no line over it: 100 ms frames of the separated vocals within
# 15 dB of the track's usual loud level (its 90th percentile), joined across pauses under
# 300 ms; stretches of 1.5 s or more outside every line (and 200 ms around each) are heard
# again. Words other than cries (啊, 嗯…) make the stretch a note.
VOICED_FRAME_MS = 100
VOICED_RATE = 16000
VOICED_RANGE_DB = 15.0
VOICED_JOIN_MS = 300
VOICED_MIN_MS = 1500
LINE_MARGIN_MS = 200
CRIES = re.compile(
    r"(?:[\s啊阿嗯哦噢呀哈嘿呃唔喔诶欸,.!?，。！？…~、-]|\b(?:ah|oh|yeah|hey|ha|yo)\b)+",
    re.IGNORECASE,
)
MIN_HEARD_CHARS = 3
# The letters a language is written in, for the words heard to count.
SCRIPTS = {
    "zh": r"[\u4e00-\u9fff]",
    "ja": r"[\u3040-\u30ff\u4e00-\u9fff]",
    "ko": r"[\uac00-\ud7af]",
}

AWAITING_SQL = """
SELECT r.aweme_id, r.generation
  FROM localization.runs r
 WHERE r.status IN ('ready_for_review', 'needs_human')
   AND r.project_key = 'review/' || r.aweme_id || '/g' || r.generation::text || '/head.json'
   -- Only the newest generation: an older one left waiting is not what will be watched.
   AND r.generation = (SELECT max(x.generation) FROM localization.runs x
                        WHERE x.aweme_id = r.aweme_id)
   AND NOT EXISTS (SELECT FROM review_decisions d
                    WHERE d.aweme_id = r.aweme_id AND d.generation = r.generation)
   AND NOT EXISTS (SELECT FROM localization.final_renders f
                    WHERE f.aweme_id = r.aweme_id AND f.generation = r.generation)
   AND NOT EXISTS (SELECT FROM localization.review_status s
                    WHERE s.aweme_id = r.aweme_id AND s.generation = r.generation
                      AND s.audited_at IS NOT NULL)
 ORDER BY r.aweme_id, r.generation
"""

RECORD_SQL = """
INSERT INTO localization.review_status
  (aweme_id, generation, revision, audit_notes, audited_revision, audit_cleared, audited_at)
VALUES (%(aweme)s, %(gen)s, %(revision)s, %(notes)s, %(revision)s, %(cleared)s, now())
ON CONFLICT (aweme_id, generation) DO UPDATE
   SET audit_notes = EXCLUDED.audit_notes, audited_revision = EXCLUDED.audited_revision,
       audit_cleared = EXCLUDED.audit_cleared, audited_at = now()
"""


def mmss(ms: int) -> str:
    return f"{ms // 60000}:{ms // 1000 % 60:02d}"


def _key(text: str) -> str:
    return re.sub(r"[^\w]", "", text.lower())


def _sentences(text: str) -> list[str]:
    """The sentences of a caption, as keys, leaving out the short ones."""
    parts = (_key(p) for p in re.split(r"(?<=[.?!…])\s+", text))
    return [p for p in parts if len(p) >= ECHO_MIN_CHARS]


def speech_ms(wav: bytes) -> int:
    """How long a voice clip speaks: up to the last window above the silence level."""
    with wave.open(io.BytesIO(wav)) as clip:
        rate, channels, width = clip.getframerate(), clip.getnchannels(), clip.getsampwidth()
        frames = clip.readframes(clip.getnframes())
    if width != 2 or not frames:
        return 0
    samples = array.array("h", frames)[::channels]
    window = max(1, rate * WINDOW_MS // 1000)
    levels = [max(abs(v) for v in samples[i : i + window]) for i in range(0, len(samples), window)]
    peak = max(levels) or 1
    loud = [i for i, level in enumerate(levels) if level > peak * SILENT]
    return (loud[-1] + 1) * WINDOW_MS if loud else 0


@dataclass
class Audit:
    edits: dict[int, tuple[str, int, int]] = field(default_factory=dict)
    sung: list[int] = field(default_factory=list)
    notes: list[dict] = field(default_factory=list)
    cleared: list[int] = field(default_factory=list)

    def note(self, kind: str, at_ms: int, text: str) -> None:
        self.notes.append({"kind": kind, "at_ms": at_ms, "text": text})


def plan(cues, speech_of, duration_ms: int) -> Audit:
    """What to fix and what to tell the reviewer. `speech_of(cue)` is how long the cue's
    voice speaks, in its own (unstretched) milliseconds."""
    audit = Audit()
    now = {c.id: [c.text_vi, c.start_ms, c.end_ms] for c in cues}
    order = list(cues)
    index = {c.id: i for i, c in enumerate(order)}

    def start_after(i: int) -> int:
        return now[order[i + 1].id][1] if i + 1 < len(order) else duration_ms

    # Repeats of a line.
    i = 0
    while i < len(order):
        first = order[i]
        key = _key(first.text_vi)
        j = i
        while (
            key
            and j + 1 < len(order)
            and _key(order[j + 1].text_vi) == key
            and order[j + 1].start_ms - order[j].end_ms < REPEAT_MS
        ):
            j += 1
        run = order[i : j + 1]
        voiced = [c for c in run if c.clip is not None]
        if len(run) > 1 and voiced:
            adjacent = all(
                b.start_ms - a.end_ms <= ADJACENT_MS for a, b in zip(run, run[1:], strict=False)
            )
            if adjacent:
                keeper, extra = voiced[0], voiced[1:]
                for copy in extra:
                    now[copy.id] = ["", max(copy.start_ms, copy.end_ms - 10), copy.end_ms]
                if extra:
                    k = index[keeper.id]
                    end = min(keeper.start_ms + HOLD_MS, start_after(k))
                    if end > now[keeper.id][2]:
                        now[keeper.id][2] = end
                    audit.note(
                        "fixed",
                        keeper.start_ms,
                        f"Đã xoá {len(extra)} câu “{keeper.text_vi}” bị đọc lặp.",
                    )
            elif len(voiced) > 1:
                audit.note(
                    "check",
                    first.start_ms,
                    f"Câu “{first.text_vi}” được đọc {len(voiced)} lần liền nhau. Nghe xem bản "
                    "gốc có nói lặp không; nếu không thì xoá câu thừa.",
                )
        i = j + 1

    # The short last lines of a song, dubbed because they were too short to be asked.
    songs_of = song_lines(order, {c.id for c in order if kept_original(c)})

    def next_to_song(i: int) -> bool:
        c = order[i]
        near = [order[j] for j in (i - 1, i + 1) if 0 <= j < len(order)]
        return any(
            n.id in songs_of
            and (
                0 <= c.start_ms - n.end_ms <= SUNG_NEIGHBOUR_MS
                or 0 <= n.start_ms - c.end_ms <= SUNG_NEIGHBOUR_MS
            )
            for n in near
        )

    for i, c in enumerate(order):
        short = c.end_ms - c.start_ms < MIN_SINGING_MS
        if c.clip is not None and now[c.id][0].strip() and short and next_to_song(i):
            audit.sung.append(c.id)
            # Fixed, but the song it joined may be speech over music the singing check took
            # for singing: the reviewer listens once.
            audit.note(
                "check",
                c.start_ms,
                f"Đã chuyển câu “{c.text_vi}” thành lời hát (bỏ giọng đọc, giữ tiếng hát gốc). "
                "Nghe lại; nếu đây là lời thoại thì đọc lại giọng câu này.",
            )

    # Speech running into the next voice.
    def voice_start(c) -> int:
        return c.audio_start_ms + now[c.id][1] - c.start_ms

    live = [
        c for c in order if c.clip is not None and now[c.id][0].strip() and c.id not in audit.sung
    ]
    unfixed: set[int] = set()
    for before, after in zip(live, live[1:], strict=False):
        speech_end = voice_start(before) + round(speech_of(before) / before.stretch_ratio)
        over = speech_end - voice_start(after)
        if over <= OVERLAP_MS:
            continue
        start = speech_end + GAP_MS
        room = start_after(index[after.id])
        end = max(now[after.id][2], min(room, start + after.audio_duration_ms))
        fits = (
            start - now[after.id][1] <= MAX_SHIFT_MS
            and end > start
            and after.audio_duration_ms <= (end - start) * MAX_STRETCH
        )
        if fits:
            now[after.id][1:] = [start, end]
            audit.note(
                "fixed",
                after.start_ms,
                f"Đã dời câu “{after.text_vi}” lùi {(start - after.start_ms) / 1000:.2f}s cho "
                "khỏi đè giọng câu trước.",
            )
        else:
            unfixed.add(before.id)
            audit.note(
                "check",
                before.start_ms,
                f"Giọng câu “{before.text_vi}” đè lên câu sau {over / 1000:.2f}s, không đủ chỗ "
                "để dời. Nghe lại; có thể rút gọn câu.",
            )
    audit.cleared = [c.id for c in live if only_overruns(c) and c.id not in unfixed]

    # Sung stretches, and any voice inside one.
    songs: list[list[int]] = []
    for c in order:
        if kept_original(c):
            if songs and c.start_ms - songs[-1][1] <= SONG_GAP_MS:
                songs[-1][1], songs[-1][2] = c.end_ms, songs[-1][2] + 1
            else:
                songs.append([c.start_ms, c.end_ms, 1])
    sung = [c for c in order if kept_original(c)]

    def between_sung(c) -> bool:
        # Dialogue over a soundtrack has sung lines around it too, but not right up to it.
        before = [s for s in sung if s.end_ms <= c.start_ms]
        after = [s for s in sung if s.start_ms >= c.end_ms]
        return bool(before and after) and (
            c.start_ms - before[-1].end_ms <= SONG_SANDWICH_MS
            and after[0].start_ms - c.end_ms <= SONG_SANDWICH_MS
        )

    suspects = [c for c in live if now[c.id][0].strip() and between_sung(c)]
    for start, end, count in songs:
        if count < SONG_MIN_LINES:
            # One or two lines alone are as often speech over music as singing.
            lone = [c for c in order if kept_original(c) and start <= c.start_ms < end]
            for c in lone:
                audit.note(
                    "check",
                    c.start_ms,
                    f"Câu “{c.text_vi}” đang giữ tiếng gốc vì được nhận là hát. Nghe lại; nếu "
                    "đây là lời thoại thì đọc lại giọng câu này.",
                )
            continue
        audit.note(
            "info",
            start,
            f"Đoạn hát {mmss(start)}–{mmss(end)} ({count} câu): giữ tiếng hát gốc, chỉ hiện "
            "phụ đề. Nghe xem đúng là hát không.",
        )
        inside = [c for c in suspects if start < c.start_ms < end]
        if inside:
            audit.note(
                "check",
                inside[0].start_ms,
                f"Trong đoạn hát {mmss(start)}–{mmss(end)} có {len(inside)} câu đang được lồng "
                f"giọng, ví dụ “{inside[0].text_vi}” ({mmss(inside[0].start_ms)}). Nghe xem có "
                "phải lời hát không; nếu đúng thì xoá giọng các câu đó.",
            )

    # Two lines next to each other saying the same sentence.
    for c, other in zip(order, order[1:], strict=False):
        if not (now[c.id][0].strip() and now[other.id][0].strip()):
            continue
        if c.clip is None and other.clip is None:
            continue
        if other.start_ms - c.end_ms >= REPEAT_MS or _key(other.text_vi) == _key(c.text_vi):
            continue
        theirs = _sentences(other.text_vi)
        said = [
            p
            for p in re.split(r"(?<=[.?!…])\s+", c.text_vi)
            if _key(p) in theirs and len(_key(p)) >= ECHO_MIN_CHARS
        ]
        if said:
            audit.note(
                "check",
                c.start_ms,
                f"Hai câu liền nhau {mmss(c.start_ms)} và {mmss(other.start_ms)} cùng có "
                f"“{said[0]}”. Nghe bản gốc: câu nào không có lời đó (ví dụ chỉ có chữ trên "
                "màn hình) thì xoá phần lặp.",
            )

    audit.edits = {
        c.id: tuple(now[c.id])
        for c in order
        if tuple(now[c.id]) != (c.text_vi, c.start_ms, c.end_ms)
    }
    audit.notes.sort(key=lambda n: n["at_ms"])
    return audit


def voiced_without_line(samples: np.ndarray, cues) -> list[tuple[int, int]]:
    """The stretches (start and end in ms) where the mono vocals `samples` at `VOICED_RATE`
    are loud and no line is."""
    n = VOICED_RATE * VOICED_FRAME_MS // 1000
    if len(samples) < n:
        return []
    frames = samples[: len(samples) // n * n].reshape(-1, n).astype(np.float64)
    db = 10 * np.log10((frames**2).mean(axis=1) + 1e-12)
    loud = np.percentile(db, 90)
    voiced: list[tuple[int, int]] = []
    for index in np.flatnonzero(db > loud - VOICED_RANGE_DB):
        start, end = int(index) * VOICED_FRAME_MS, (int(index) + 1) * VOICED_FRAME_MS
        if voiced and start - voiced[-1][1] < VOICED_JOIN_MS:
            voiced[-1] = (voiced[-1][0], end)
        else:
            voiced.append((start, end))
    lines = sorted((c.start_ms - LINE_MARGIN_MS, c.end_ms + LINE_MARGIN_MS) for c in cues)
    found = []
    for start, end in voiced:
        pieces = [(start, end)]
        for line_start, line_end in lines:
            pieces = [
                part
                for a, b in pieces
                for part in (
                    [(a, b)]
                    if line_end <= a or line_start >= b
                    else [(a, line_start), (line_end, b)]
                )
                if part[1] - part[0] > 0
            ]
        found += [(a, b) for a, b in pieces if b - a >= VOICED_MIN_MS]
    return found


def written_in(text: str) -> str | None:
    """The language most of `text` is written in, of those in `SCRIPTS`; kana before Han,
    which Japanese shares."""
    counts = {
        "ko": len(re.findall(SCRIPTS["ko"], text)),
        "ja": len(re.findall(r"[\u3040-\u30ff]", text)) * 3,
        "zh": len(re.findall(SCRIPTS["zh"], text)),
    }
    best = max(counts, key=lambda k: counts[k])
    return best if counts[best] >= MIN_HEARD_CHARS else None


def words_of(text: str, language: str | None = None) -> str:
    """What was heard, empty when it is only cries or not in the video's language: on
    applause or music the recognizer makes up stock phrases ("Thank you.", "감사합니다")."""
    text = text.strip()
    if "\ufffd" in text:
        return ""
    script = SCRIPTS.get((language or "").split("-")[0])
    letters = re.findall(script, text) if script else CRIES.sub("", text)
    return text if len(letters) >= MIN_HEARD_CHARS else ""


def edited(cue, text: str, start: int, end: int):
    """The cue as a reviewer's save would leave it (see Service.save_edits)."""
    return cue.model_copy(
        update={
            "text_vi": text,
            "spoken_text": "" if (not text and cue.clip is None) else cue.spoken_text,
            "start_ms": start,
            "end_ms": end,
            "status": "translated" if text else "unresolved",
            "reason": None if text else "Blank caption saved by the review check",
        }
    )


def sung(cue):
    """The cue as a sung line: captioned, never voiced (see models.kept_original)."""
    return cue.model_copy(
        update={
            "clip": None,
            "spoken_text": cue.text_vi,
            "audio_start_ms": cue.start_ms,
            "audio_duration_ms": 0,
            "stretch_ratio": 1.0,
            "overflow_unresolved": False,
        }
    )


def needs_voice(cue) -> bool:
    """Whether a saved cue's voice has to be made again (see service.voiced)."""
    if not mismatch(cue):
        return False
    return cue.end_ms > cue.start_ms if cue.text_vi.strip() else cue.clip is not None


class Auditor:
    def __init__(self, repo, service, temporal, stt=None):
        self.repo = repo
        self.service = service
        self.temporal = temporal
        self.stt = stt

    def source_language(self, project) -> str | None:
        """The language the run heard the video in."""
        prefix = f"work/{project.aweme_id}/g{project.generation}/r0/"
        for name in ("transcript.singing.json", "transcript.json"):
            try:
                doc = read_transcript_document(self.repo.store, prefix + name)
            except ArtifactMissingError:
                continue
            return doc.language or written_in(" ".join(s.text for s in doc.segments))
        return None

    async def missed_words(self, project) -> list[dict]:
        """Notes for the stretches where the original voice speaks or sings with no line."""
        if self.stt is None:
            return []
        data = await asyncio.to_thread(self.repo.read_asset, project.vocals)
        with tempfile.NamedTemporaryFile(suffix=".wav") as vocals:
            vocals.write(data)
            vocals.flush()
            decoded = await asyncio.to_thread(
                run_ffmpeg,
                ["-i", vocals.name, "-ac", "1", "-ar", str(VOICED_RATE), "-f", "f32le", "-"],
            )
        samples = np.frombuffer(decoded.stdout, dtype=np.float32)
        language = await asyncio.to_thread(self.source_language, project)
        notes = []
        for start, end in voiced_without_line(samples, project.cues):
            begin = start * VOICED_RATE // 1000
            stop = end * VOICED_RATE // 1000
            wav = io.BytesIO()
            with wave.open(wav, "wb") as out:
                out.setnchannels(1)
                out.setsampwidth(2)
                out.setframerate(VOICED_RATE)
                out.writeframes(
                    (np.clip(samples[begin:stop], -1, 1) * 32767).astype(np.int16).tobytes()
                )
            try:
                heard = await self.stt.transcribe(
                    wav.getvalue(), language=language, pin_language=language is not None
                )
            except ProviderError as exc:
                # A cry or a breath can make the recognizer fail: that stretch has no words.
                log.info("missed words at %s not heard: %s", mmss(start), exc)
                continue
            words = words_of(" ".join(seg.text for seg in heard.segments), language)
            if words:
                notes.append(
                    {
                        "kind": "check",
                        "at_ms": start,
                        "text": f"Từ {mmss(start)} đến {mmss(end)} bản gốc có lời “{words}” "
                        "nhưng không có dòng nào, nên tiếng gốc ở đó bị mất (nhạc nghe nhỏ "
                        "hơn bản gốc). Thêm dòng cho lời này.",
                    }
                )
        return notes

    async def audit_one(self, aweme: str, generation: int) -> dict | None:
        """The record to write, or None when the project must wait for the next scan."""
        _, project, etag = await asyncio.to_thread(self.repo.current, aweme, generation)
        if project.localize_mode == "subtitles_only":
            return {"revision": project.revision_id, "notes": [], "cleared": []}
        if await asyncio.to_thread(self.repo.local_state, aweme, generation, project):
            return None
        sizes: dict[int, int] = {}

        def speech_of(cue) -> int:
            if cue.id not in sizes:
                sizes[cue.id] = speech_ms(self.repo.read_asset(cue.clip))
            return sizes[cue.id]

        audit = await asyncio.to_thread(plan, project.cues, speech_of, project.duration_ms)
        try:
            audit.notes = sorted(
                audit.notes + await self.missed_words(project), key=lambda n: n["at_ms"]
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("review audit %s/g%s: missed words not checked: %s",
                        aweme, generation, type(exc).__name__)  # fmt: skip
        revision = project.revision_id
        if audit.edits or audit.sung:
            revision = await self._fix(aweme, generation, project, etag, audit)
            if revision is None:
                return None
        return {"revision": revision, "notes": audit.notes, "cleared": audit.cleared}

    async def _fix(self, aweme, generation, project, etag, audit) -> str | None:
        cues = tuple(
            sung(c)
            if c.id in audit.sung
            else edited(c, *audit.edits[c.id])
            if c.id in audit.edits
            else c
            for c in project.cues
        )
        visual = capture_visual(self.repo.read_asset(project.html), project.cues)
        candidate = await asyncio.to_thread(
            self.repo.prepare, project, cues, visual, operation=OPERATION
        )
        try:
            await asyncio.to_thread(self.repo.activate, candidate, etag)
        except Conflict:
            return None
        # A line made sung has no voice left to make; the batch remixes it with the singing.
        ids = [c.id for c in cues if c.id in audit.sung or (c.id in audit.edits and needs_voice(c))]
        if not ids:
            return candidate.revision_id
        from localization.review_bridge.service import workflow_id
        from localization.workflows.revoice_caption import RevoiceBatchWorkflow

        request = str(uuid.uuid4())
        key = self.repo.request_key(aweme, generation, request)
        batch = RevoiceCues(
            requestId=request, cueIds=tuple(ids), baseRevision=candidate.revision_id
        )
        try:
            await asyncio.to_thread(self.service.reserve_cues, aweme, generation, batch, key)
            await asyncio.to_thread(self.service.claim_slot, key)
            handle = await self.temporal.start_workflow(
                RevoiceBatchWorkflow.run,
                args=[key, ids],
                id=workflow_id(key),
                task_queue="workflows",
            )
            result = await asyncio.wait_for(handle.result(), REVOICE_TIMEOUT.total_seconds())
        except Exception as exc:  # noqa: BLE001
            # The new revision is HEAD already: record it with the notes below, never
            # check it again as if nothing had been changed.
            result = {"status": "failed", "error": type(exc).__name__}
        if result.get("status") != "completed":
            # The captions are saved; their voices are not. Say so instead of "fixed".
            for note in audit.notes:
                if note["kind"] == "fixed":
                    note["kind"] = "check"
                    note["text"] = "Chưa đọc lại giọng được: " + note["text"]
            log.warning("review audit %s/g%s: revoice %s", aweme, generation, result.get("status"))
            return candidate.revision_id
        return result.get("revision", candidate.revision_id)


def _stt():
    """The speech recognizer that hears missed words again, or None when none is set."""
    from localization.config import load_settings
    from localization.providers.openai_stt import OpenAICompatStt

    try:
        return OpenAICompatStt.from_settings(load_settings())
    except Exception as exc:  # noqa: BLE001
        log.warning("review audit: missed words not checked, no speech recognizer: %s", exc)
        return None


async def _run(conn, repo, connect_temporal, stopping) -> int:
    from localization.review_bridge.service import Service

    rows = conn.execute(AWAITING_SQL).fetchall()
    if not rows:
        return 0
    temporal = await connect_temporal()
    auditor = Auditor(repo, Service(repo, temporal), temporal, _stt())
    done = 0
    for row in rows:
        if stopping is not None and stopping.is_set():
            break
        aweme, generation = row["aweme_id"], row["generation"]
        try:
            record = await auditor.audit_one(aweme, generation)
        except Exception as exc:  # noqa: BLE001
            log.warning("review audit of %s/g%s failed: %s", aweme, generation, type(exc).__name__)
            continue
        if record is None:
            continue
        conn.execute(
            RECORD_SQL,
            {
                "aweme": aweme,
                "gen": generation,
                "revision": record["revision"],
                "notes": json.dumps(record["notes"], ensure_ascii=False),
                "cleared": record["cleared"],
            },
        )
        kinds = [n["kind"] for n in record["notes"]]
        log.info(
            "review audit %s/g%s: %d fixed, %d to check",
            aweme, generation, kinds.count("fixed"), kinds.count("check"),
        )  # fmt: skip
        done += 1
    return done


def audit(conn, repo, connect_temporal, stopping=None) -> int:
    """Returns how many projects were checked; one broken project never stops the rest."""
    try:
        return asyncio.run(_run(conn, repo, connect_temporal, stopping))
    except Exception as exc:  # noqa: BLE001
        log.warning("review audit skipped: %s", type(exc).__name__)
        return 0
