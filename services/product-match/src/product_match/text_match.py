"""How well a Douyin caption names the product: by its model (tier 2), only its brand (tier 1),
or neither (tier 0).

Phase 1 found captions the stronger signal where sellers write the model name (`夜灯3` matched
all six right Xiaomi videos and no wrong one), and useless where the product has none.
"""

import re
import unicodedata
from dataclasses import dataclass

_SPACE = re.compile(r"[\s\u200b-\u200d\ufeff]+")


def normalize(text: str) -> str:
    """Full-width folded (NFKC), lower case, every whitespace and zero-width character removed:
    `Life 7` and `ｌｉｆｅ７` both become `life7`, so a token matches however the caption spaces it."""
    return _SPACE.sub("", unicodedata.normalize("NFKC", text).lower())


@dataclass(frozen=True)
class Tokens:
    brand: tuple[str, ...]
    model: tuple[str, ...]


def _usable(token: str) -> bool:
    # One character, or a token without letters (`3`, `045`, `3.0`), occurs in almost every
    # caption; a short Latin token (`mi`, `l7`) matches inside other words (`mini`).
    if len(token) < 2 or not any(ch.isalpha() for ch in token):
        return False
    return len(token) >= 3 or not token.isascii()


def _clean(raw: list[str]) -> list[str]:
    out: list[str] = []
    for token in map(normalize, raw):
        if _usable(token) and token not in out:
            out.append(token)
    return out


def clean_tokens(brand: list[str], model: list[str]) -> Tokens:
    """Normalized, deduplicated tokens. A model token found inside a brand token (`life` in
    `jisulife`) would lift every brand caption to tier 2, so it is dropped."""
    brands = _clean(brand)
    models = [t for t in _clean(model) if not any(t in b for b in brands)]
    return Tokens(brand=tuple(brands), model=tuple(models))


@dataclass(frozen=True)
class TextMatch:
    tier: int
    matched_tokens: list[str]


def match(desc: str, tokens: Tokens) -> TextMatch:
    text = normalize(desc)
    model = [t for t in tokens.model if t in text]
    brand = [t for t in tokens.brand if t in text]
    tier = 2 if model else 1 if brand else 0
    return TextMatch(tier=tier, matched_tokens=model + brand)
