"""Shared test helpers.

The fixtures under `fixtures/` are real Douyin search responses from the phase-1 measurement
(2026-11-26), cut down to the fields this package reads; cover URLs keep their path only and no
cookie, account id or request log id is kept. `xiaomi-*` is the search `米家 感应夜灯3`,
`deli-page1` the search `得力 桌面吸尘器` (the only page with `guide_search_words`).
"""

import json
from pathlib import Path

FIXTURES = Path(__file__).parent / "fixtures"


def load_json(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def load_page(name: str) -> list[dict]:
    """The `aweme_info` of every item on a fixture page, in search order."""
    return [item["aweme_info"] for item in load_json(name)["data"]]
