"""The Subtitle Translator: the burned-in subtitle of a video, translated as a track of its own.

Every source line is one subtitle on screen, and every translated line is the subtitle that
replaces it, so the answer is checked line for line against what was asked. Nothing the dubbing
voice says reaches this agent: it reads the subtitle lines and the channel's glossary, nothing
else.

The whole track is translated at once, so the model can choose words, names and idioms from the
full story. A track longer than `MAX_SEGMENTS` lines (the Localizer's own limit) is translated
in windows of at most `WINDOW_SEGMENTS`; each window carries a few neighbouring lines as
read-only context and may not answer for them.

The answer is checked in plain code. A line that is missing, empty, or has a character the
caption font cannot show, goes back in ONE repair request per window together with what is wrong
with it; so does a line that does not fit two caption lines in the box the video gives it, or
that drops a glossary term its source says. After the repair:

- a missing, empty or unshowable line ends the run (`TranslationFailed`, never retried);
- a line that is still too long keeps its words, is marked `inferred` with the reason
  `LONG_REASON`, and blocks review until a person shortens it (a line is never split in time);
- a line with a phone number, an address, a social-media id or a call to follow or message
  someone, in the source or in the translation, is removed: `unresolved`, "contact removed".

Text read out of the video is untrusted and reaches the model inside an
`<untrusted_video_text>` block.
"""

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal

from pydantic_ai import Agent
from pydantic_ai.agent import AgentModelSettings
from pydantic_ai.exceptions import UnexpectedModelBehavior
from pydantic_ai.models import Model
from pydantic_ai.settings import ModelSettings
from pydantic_ai.usage import UsageLimits

from localization.agents.answer_only import answer_only_settings
from localization.agents.localizer import wrap_untrusted
from localization.agents.localizer_single import DATA_RULE
from localization.agents.temporal import MAX_SEGMENTS, localizer_windows
from localization.contracts.base import Contract
from localization.contracts.models import LocalizedLine, LocalizedLines
from localization.contracts.source_subtitles import (
    SourceSubtitleLine,
    SubtitleScript,
    SubtitleScriptLine,
)
from localization.text.glyphs import foreign_chars, foreign_chars_note
from localization.text.safety import find_contacts, normalise

PROMPT_VERSION = "subtitle-translator-1"
TRANSLATE_NAME = "subtitle_translator"
REPAIR_NAME = "subtitle_translator_repair"

# Reading speed a subtitle may ask of the viewer, and the room a line is never given less of.
CHARS_PER_SECOND = 17
MIN_BUDGET_CHARS = 12
# Neighbouring lines shown around a window (context only).
CONTEXT_LINES = 10
# Neighbours shown around a line that is sent back for repair.
REPAIR_CONTEXT_LINES = 2

LONG_REASON = "caption longer than 2 lines; shorten it"
CONTACT_REASON = "contact removed"
DONATION_REASON = "donation appeal removed"

# One request, and one more if its answer does not parse (the agent retries that itself).
USAGE_LIMITS = UsageLimits(request_limit=2)

# Lines whose source asks viewers to reach or follow someone, which a phone number or an address
# detector cannot see: a messenger name, a "scan the code", an account to follow. Matched on the
# source, case-insensitively, after NFKC.
_CONTACT_ZH = re.compile(
    r"微信|薇信|威信|v信|vx|wechat|公众号|抖音号|私信|扫码|加群|qq|加我|加v|"
    r"(?:点|求|加)关注|关注(?:我|一下|下|吧|哦|呀|啊|\+|收藏)|点赞.{0,4}关注|follow\s*me",
    re.IGNORECASE,
)
# The same calls as the translation says them, for a model that wrote one out and labelled it an
# ordinary line. Narrow on purpose: "theo dõi nhiệt độ" is ordinary speech.
_CONTACT_VI = re.compile(
    r"theo dõi (?:kênh|tài khoản|trang|mình|tôi|em|bọn mình|chúng tôi)|nhớ (?:like|theo dõi)|"
    r"đăng ký kênh|kết bạn|nhắn tin (?:cho|riêng)|\binbox\b|\bzalo\b|wechat|telegram|"
    r"\bfanpage\b|\bfollow\b",
    re.IGNORECASE,
)
# What a stored subtitle line may hold (`SubtitleScriptLine.text_vi`).
MAX_LINE_CHARS = 1000

INSTRUCTIONS = f"""\
You translate the subtitle of a short video into Vietnamese subtitles.

{DATA_RULE}
The request holds every subtitle line of the video in order: its id, when it shows, how long it
shows and how many characters its Vietnamese may have. Each source line is one subtitle on
screen, and your line replaces it for as long as it shows.

For every line:
- Translate the line's meaning, keeping it as short as a subtitle must be: it has to read in
  its time and fit in at most two lines of the caption box. Shorten and rephrase rather than
  run over the character budget.
- Use the whole video to choose words, names and idioms; a line is often half a sentence, so
  read it with its neighbours. Do not move meaning from one line to another, and add nothing.
- Use the glossary terms exactly.
- Never put a web address, domain name, e-mail address, phone number or social-media id in a
  line unless the source line has it.
- Lines marked as context are shown only to help you read: never return their ids.

Remove what must not appear on screen. Return such a line as unresolved: status "unresolved",
exactly empty text_vi and a reason:
- a line that gives or asks for a way to contact someone (phone number, messenger or social
  account, id, link, "scan the code") or asks viewers to follow, subscribe to or message an
  account: reason "{CONTACT_REASON}";
- a line that asks viewers to donate, give money, tip, send gifts or otherwise pay to support
  the show, the channel or the creator: reason "{DONATION_REASON}". A line that merely talks about
  money, a price or a charity without asking the viewer to give is translated as usual, and so is
  a request to like, share or comment.

Return one line for every id you were asked for (not for context lines): no id missing, none
repeated, none invented. Each line has id, text_vi, status and reason. status is "translated"
with reason null for an ordinary line; "inferred" with a short reason only when the source
reading is damaged and you recovered it from the neighbouring lines; "unresolved" as above.
Status and reason are review notes, never words to put in a caption.
"""

REPAIR_INSTRUCTIONS = f"""\
You translate the subtitle of a short video into Vietnamese subtitles. Some lines of your
translation broke a check; the request shows each one with what is wrong.

{DATA_RULE}
Rewrite only those lines: keep the meaning and the facts, use the glossary terms exactly, and
stay within the character budget and the two caption lines. Never put a web address, domain
name, e-mail address, phone number or social-media id in a line unless its source has it. A line
that gives a way to contact someone or asks viewers to follow or pay is returned as unresolved
(empty text_vi, reason "{CONTACT_REASON}" or "{DONATION_REASON}"). Return one line for each id you
are given and for no other id; neighbouring lines are context only.
"""


class TranslationFailed(Exception):
    """The translator could not produce a usable line for every source line. Asking again
    would not help: the activity ends the run with it."""


class Term(Contract):
    term_zh: str
    term_vi: str
    note: str | None = None


@dataclass(frozen=True)
class Caption:
    """What the caption box allows, measured with the project's font (see the activity)."""

    fits: Callable[[str], bool]
    unshowable: Callable[[str], list[str]]
    # Characters of Vietnamese that fill two caption lines.
    capacity_chars: int


def budget_chars(duration_ms: int, capacity_chars: int) -> int:
    """The characters a line of `duration_ms` may have: what reads at `CHARS_PER_SECOND`,
    held to what fits two caption lines, and never less than `MIN_BUDGET_CHARS`."""
    reading = round(CHARS_PER_SECOND * duration_ms / 1000)
    return max(MIN_BUDGET_CHARS, min(capacity_chars, reading))


def is_contact_line(text_zh: str) -> bool:
    """Whether the source line gives or asks for a way to reach someone."""
    clean = normalise(text_zh)
    return bool(find_contacts(clean) or _CONTACT_ZH.search(clean))


def has_contact_text(text_vi: str) -> bool:
    """Whether a translated line gives a way to reach someone or asks viewers to follow."""
    clean = normalise(text_vi)
    return bool(find_contacts(clean) or _CONTACT_VI.search(clean))


@dataclass(frozen=True)
class Brief:
    """A source line as the request shows it."""

    id: int
    start_ms: int
    end_ms: int
    text_zh: str
    budget: int

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms


def briefs(lines: Sequence[SourceSubtitleLine], capacity_chars: int) -> list[Brief]:
    return [
        Brief(
            line.id,
            line.start_ms,
            line.end_ms,
            line.text_zh,
            budget_chars(line.end_ms - line.start_ms, capacity_chars),
        )
        for line in lines
    ]


def _line(brief: Brief) -> str:
    return (
        f"[{brief.id}] {brief.start_ms}-{brief.end_ms} ms ({brief.duration_ms} ms), "
        f"up to {brief.budget} characters: {brief.text_zh}"
    )


def _context_line(brief: Brief) -> str:
    return f"[{brief.id}] {brief.start_ms}-{brief.end_ms} ms: {brief.text_zh}"


def _glossary_block(terms: Sequence[Term]) -> str:
    if not terms:
        return "Glossary: no entries for this video."
    rows = [f"{t.term_zh} → {t.term_vi}" + (f" ({t.note})" if t.note else "") for t in terms]
    return "Glossary terms (use them exactly):\n" + wrap_untrusted("\n".join(rows))


def _context_block(title: str, rows: Sequence[Brief]) -> str:
    if not rows:
        return ""
    body = "\n".join(_context_line(r) for r in rows)
    return f"\n\n{title} (context only, do not return these ids):\n" + wrap_untrusted(body)


def render_prompt(
    window: Sequence[Brief],
    before: Sequence[Brief],
    after: Sequence[Brief],
    terms: Sequence[Term],
) -> str:
    ids = ", ".join(str(b.id) for b in window)
    body = "\n".join(_line(b) for b in window)
    return (
        f"Translate these subtitle lines into Vietnamese. The line ids are {ids}.\n\n"
        f"Subtitle lines:\n{wrap_untrusted(body)}"
        f"{_context_block('Earlier lines', before)}{_context_block('Later lines', after)}"
        f"\n\n{_glossary_block(terms)}"
    )


Kind = Literal["unusable", "too_long", "missing_term"]


@dataclass(frozen=True)
class Problem:
    kind: Kind
    note: str


def _missing_terms(terms: Sequence[Term], source: str, text: str) -> list[Term]:
    spoken, written = normalise(source).casefold(), normalise(text).casefold()
    return [
        t
        for t in terms
        if (zh := normalise(t.term_zh.strip()).casefold())
        and zh in spoken
        and normalise(t.term_vi.strip()).casefold() not in written
    ]


def assess(
    window: Sequence[Brief],
    answer: LocalizedLines,
    terms: Sequence[Term],
    caption: Caption,
) -> tuple[dict[int, LocalizedLine], dict[int, Problem]]:
    """The first answer for each id of `window` and what is wrong with it. An id nobody asked
    for is ignored (every line is matched by id, so it cannot shift another); an id answered
    twice with different words is a problem of that line, with the same words it is one line."""
    wanted = {b.id for b in window}
    first: dict[int, LocalizedLine] = {}
    conflicting: set[int] = set()
    for line in answer.lines:
        if line.id not in wanted:
            continue
        if line.id not in first:
            first[line.id] = line
        elif line.text_vi.strip() != first[line.id].text_vi.strip() or (
            line.status != first[line.id].status
        ):
            conflicting.add(line.id)
    problems: dict[int, Problem] = {}
    for brief in window:
        line = first.get(brief.id)
        if line is None:
            problems[brief.id] = Problem("unusable", "no line was returned for this id")
            continue
        text = line.text_vi.strip()
        if brief.id in conflicting:
            problems[brief.id] = Problem("unusable", "this id was answered twice, differently")
        elif line.status == "unresolved":
            continue
        elif not text:
            problems[brief.id] = Problem("unusable", "the line is empty")
        elif len(text) > MAX_LINE_CHARS:
            problems[brief.id] = Problem(
                "unusable", f"the line is over {MAX_LINE_CHARS} characters: write one subtitle"
            )
        elif chars := (foreign_chars(text) or caption.unshowable(text)):
            problems[brief.id] = Problem(
                "unusable",
                "the line has characters the caption font cannot show "
                f"({foreign_chars_note(chars)}): write them out in Vietnamese or leave them out",
            )
        elif has_contact_text(text):
            continue  # removed when the track is finished, whatever else is wrong with it
        else:
            notes: list[str] = []
            kind: Kind = "missing_term"
            if lost := _missing_terms(terms, brief.text_zh, text):
                kept = "; ".join(f"{t.term_zh} → {t.term_vi}" for t in lost)
                notes.append(
                    f"the source says glossary term(s) the line leaves out: {kept}. "
                    "Put each one in, exactly as given, and shorten the rest instead"
                )
            if not caption.fits(text):
                kind = "too_long"
                notes.append(
                    f"the line has {len(text)} characters and does not fit two caption lines; "
                    f"shorten it to at most {brief.budget} characters"
                )
            if notes:
                problems[brief.id] = Problem(kind, ". ".join(notes))
    return first, problems


def render_repair_prompt(
    window: Sequence[Brief],
    answers: dict[int, LocalizedLine],
    problems: dict[int, Problem],
    terms: Sequence[Term],
) -> str:
    by_id = {b.id: b for b in window}
    parts = []
    for line_id in sorted(problems):
        brief = by_id[line_id]
        current = answers[line_id].text_vi if line_id in answers else ""
        parts.append(
            wrap_untrusted(
                f"[{brief.id}] {brief.start_ms}-{brief.end_ms} ms, "
                f"up to {brief.budget} characters\nsource: {brief.text_zh}\n"
                f"your line: {current}"
            )
            + "\nProblem: "
            + wrap_untrusted(problems[line_id].note)
        )
    near: dict[int, Brief] = {}
    order = [b.id for b in window]
    for line_id in problems:
        index = order.index(line_id)
        for other in window[
            max(0, index - REPAIR_CONTEXT_LINES) : index + REPAIR_CONTEXT_LINES + 1
        ]:
            if other.id not in problems:
                near.setdefault(other.id, other)
    return (
        f"Rewrite these lines. The line ids are {sorted(problems)}.\n\n"
        + "\n\n".join(parts)
        + f"\n\n{_glossary_block(terms)}"
        + _context_block("Neighbouring lines", [near[i] for i in sorted(near)])
    )


def merge(
    base: dict[int, LocalizedLine], repaired: LocalizedLines, asked: set[int]
) -> dict[int, LocalizedLine]:
    """`base` with the repaired lines in place of the ones they rewrite. The repair may
    answer for the ids it was asked about only, once each; anything else means the model
    lost track of the lines, which no later step can put right. A blank repair that is not
    explicitly unresolved leaves the earlier line, which then still fails its check."""
    ids = [line.id for line in repaired.lines]
    if len(set(ids)) != len(ids) or not set(ids) <= asked:
        raise TranslationFailed("the repair answered for an id it was not asked about, or twice")
    merged = dict(base)
    for line in repaired.lines:
        if line.text_vi.strip() or line.status == "unresolved":
            merged[line.id] = line
    return merged


def build_agent(
    model: Model | str,
    *,
    name: str = TRANSLATE_NAME,
    instructions: str = INSTRUCTIONS,
    model_settings: AgentModelSettings[None] | None = None,
) -> Agent[None, LocalizedLines]:
    """An agent with no tools: its answer is checked by `assess`, so a model asked once is
    never silently asked again; only an answer that does not parse is retried, once."""
    return Agent(
        model,
        name=name,
        output_type=LocalizedLines,
        instructions=instructions,
        retries={"output": 1},
        model_settings=model_settings,
    )


def windows(count: int) -> list[tuple[int, int]]:
    """The inclusive ranges of line ids that are translated together: one window for a track
    of at most `MAX_SEGMENTS` lines, near-equal windows of at most `WINDOW_SEGMENTS` above."""
    if count == 0:
        return []
    return [(0, count - 1)] if count <= MAX_SEGMENTS else localizer_windows(count)


async def _translate_window(
    ask: Agent[None, LocalizedLines],
    repair: Agent[None, LocalizedLines],
    all_lines: Sequence[Brief],
    window: Sequence[Brief],
    terms: Sequence[Term],
    caption: Caption,
) -> dict[int, LocalizedLine]:
    settings: ModelSettings = answer_only_settings(len(window))
    first_index = all_lines.index(window[0])
    last_index = first_index + len(window)
    before = all_lines[max(0, first_index - CONTEXT_LINES) : first_index]
    after = all_lines[last_index : last_index + CONTEXT_LINES]
    first = await ask.run(
        render_prompt(window, before, after, terms),
        usage_limits=USAGE_LIMITS,
        model_settings=settings,
    )
    answers, problems = assess(window, first.output, terms, caption)
    if problems:
        repaired = await repair.run(
            render_repair_prompt(window, answers, problems, terms),
            usage_limits=USAGE_LIMITS,
            model_settings=answer_only_settings(len(problems)),
        )
        answers = merge(answers, repaired.output, set(problems))
        answers, problems = assess(
            window, LocalizedLines(lines=tuple(answers.values())), terms, caption
        )
        unusable = {i: p for i, p in problems.items() if p.kind == "unusable"}
        if unusable:
            notes = "; ".join(f"line {i}: {p.note}" for i, p in sorted(unusable.items())[:10])
            raise TranslationFailed(notes)
        for line_id, problem in problems.items():
            if problem.kind == "too_long":
                kept = answers[line_id]
                reason = kept.reason if kept.status == "inferred" and kept.reason else None
                answers[line_id] = LocalizedLine(
                    id=line_id,
                    text_vi=kept.text_vi.strip(),
                    status="inferred",
                    reason=f"{reason[:400]}; {LONG_REASON}" if reason else LONG_REASON,
                )
    return answers


def finish(
    lines: Sequence[SourceSubtitleLine], answers: dict[int, LocalizedLine]
) -> SubtitleScript:
    """One script line for every source line, in order. A line with a contact, in the source or
    the translation, is removed here, so nothing a model said can put one on screen."""
    out: list[SubtitleScriptLine] = []
    for source in lines:
        line = answers.get(source.id)
        if line is None or is_contact_line(source.text_zh) or has_contact_text(line.text_vi):
            out.append(
                SubtitleScriptLine(
                    id=source.id, text_vi="", status="unresolved", reason=CONTACT_REASON
                )
            )
        elif line.status == "unresolved":
            out.append(
                SubtitleScriptLine(
                    id=source.id, text_vi="", status="unresolved", reason=line.reason
                )
            )
        else:
            out.append(
                SubtitleScriptLine(
                    id=source.id,
                    text_vi=line.text_vi.strip(),
                    status=line.status,
                    reason=line.reason,
                )
            )
    return SubtitleScript(lines=tuple(out))


async def translate(
    ask: Agent[None, LocalizedLines],
    repair: Agent[None, LocalizedLines],
    lines: Sequence[SourceSubtitleLine],
    terms: Sequence[Term],
    caption: Caption,
) -> SubtitleScript:
    """The Vietnamese subtitle for every line of `lines`. A line whose source gives a way to
    contact someone is not sent to the model at all."""
    asked = briefs(
        [line for line in lines if not is_contact_line(line.text_zh)], caption.capacity_chars
    )
    answers: dict[int, LocalizedLine] = {}
    for first, last in windows(len(asked)):
        window = asked[first : last + 1]
        answers.update(await _translate_window(ask, repair, asked, window, terms, caption))
    return finish(lines, answers)


def failure(exc: Exception) -> str:
    """What the activity writes on the run when the translator cannot finish."""
    if isinstance(exc, UnexpectedModelBehavior):
        return f"the subtitle translator gave an answer that could not be read: {exc}"
    return f"the subtitle translator could not finish: {exc}"
