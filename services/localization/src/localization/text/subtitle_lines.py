"""When two readings of a subtitle band are the same subtitle line.

Text read from frames is noisy: one character differs between two reads of one line,
a typed-out line grows frame by frame, punctuation and spacing come and go. Both the
dub's gap filler and the subtitle reader need to say "this is the line that was already
there", with their own tolerance for what counts as alike.
"""

import difflib
import re
import unicodedata
from collections.abc import Sequence

# Subtitle lines are matched strictly: one line read twice differs by a character or two,
# and two neighbouring lines of a video must never be taken for each other.
SUBTITLE_SAME_LINE_RATIO = 0.8
# Below this many characters a ratio says little (one character is 0.8 of five), so only
# equality and the prefix rule apply.
MIN_FUZZY_CHARS = 6
# A typed-out line grows from its start; a shorter prefix than this is a coincidence.
MIN_PREFIX_CHARS = 2

_NOT_TEXT = re.compile(r"[\W_]+")


def plain(text: str) -> str:
    """The characters of `text` that carry meaning: NFKC, no spacing or punctuation, lowercase."""
    return _NOT_TEXT.sub("", unicodedata.normalize("NFKC", text)).lower()


def repeats(text: str, neighbours: Sequence[str], ratio: float) -> bool:
    """Whether `text` is, to within `ratio` similarity, the text of one of `neighbours`."""
    own = plain(text)
    return any(
        difflib.SequenceMatcher(None, own, plain(other)).ratio() >= ratio for other in neighbours
    )


def same_line(a: str, b: str, ratio: float = SUBTITLE_SAME_LINE_RATIO) -> bool:
    """Whether two readings are one subtitle line: equal, one a prefix of the other (the line
    is typed out), or alike enough when both are long enough to judge. Empty text is
    never a line."""
    left, right = plain(a), plain(b)
    if not left or not right:
        return False
    if left == right:
        return True
    short, long = sorted((left, right), key=len)
    if len(short) >= MIN_PREFIX_CHARS and long.startswith(short):
        return True
    if len(short) < MIN_FUZZY_CHARS:
        return False
    return difflib.SequenceMatcher(None, left, right).ratio() >= ratio
