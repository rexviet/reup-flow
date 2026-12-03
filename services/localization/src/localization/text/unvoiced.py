"""Words the dub never says aloud. The caption still shows them; the voice leaves a
short pause where they stand, as if the word were muted.

"giết" (kill) is muted on the platforms the videos go to, so the voice skips it in
every video: a line "bày mưu giết tôi" is read "bày mưu, tôi". Pure and deterministic,
so the clip cache key is the text the voice actually reads.
"""

import re
import unicodedata

UNVOICED_WORDS: tuple[str, ...] = ("giết",)

_WORD_RE = re.compile(
    r"(?<!\w)(?:" + "|".join(map(re.escape, UNVOICED_WORDS)) + r")(?!\w)", re.IGNORECASE
)


def voiced_text(text: str) -> str:
    """`text` as the voice reads it: every unvoiced word becomes a pause (a comma),
    and the punctuation left around it is tidied. Empty when nothing is left to say."""
    composed = unicodedata.normalize("NFC", text)
    if not _WORD_RE.search(composed):
        return text
    spoken = _WORD_RE.sub(",", composed)
    spoken = re.sub(r"\s+,", ",", spoken)  # "mưu , tôi" -> "mưu, tôi"
    spoken = re.sub(r",(?:\s*,)+", ",", spoken)  # a pause next to a pause is one pause
    spoken = re.sub(r",\s*([.!?…;:])", r"\1", spoken)  # "giết." ends the sentence
    spoken = re.sub(r"([.!?…;:])\s*,", r"\1", spoken)  # "Đi! Giết" -> "Đi!"
    spoken = re.sub(r",(?=\S)", ", ", spoken)
    spoken = re.sub(r"\s{2,}", " ", spoken).strip()
    spoken = spoken.strip(", ")
    return spoken if any(c.isalnum() for c in spoken) else ""
