"""A line is listed as changed only when today's singing rules disagree with the run's
check and no reviewer has decided the line since."""

import json
from types import SimpleNamespace

from localization.contracts import SttSegment
from localization.review_worker.cue_status import DUBBED, SUNG, decided, lines, parse_clock
from localization.storage.object_store import ArtifactMissingError
from tests.review_worker.test_review_audit import cue


def segment(id, start, end, kind="speech"):
    return SttSegment(id=id, start_ms=start, end_ms=end, text=f"s{id}", kind=kind)


# A song of three lines, a short line right after it the run left as speech, then talk.
SEGMENTS = (
    segment(0, 0, 3000, "singing"),
    segment(1, 3000, 6000, "singing"),
    segment(2, 6000, 9000, "singing"),
    segment(3, 9200, 10_500),
    segment(4, 12_000, 15_000),
)


def sung(id, start, end):
    return cue(id, start, end, f"v{id}", voiced=False)


def test_a_line_the_rules_now_sing_and_nobody_touched_is_changed() -> None:
    cues = (sung(0, 0, 3000), sung(1, 3000, 6000), sung(2, 6000, 9000), cue(3, 9200, 10_500, "v3"))
    found = {line.id: line for line in lines(cues, SEGMENTS, whole_songs=False)}
    assert (found[3].state, found[3].checked, found[3].rules) == (DUBBED, DUBBED, SUNG)
    assert found[3].changed
    assert not any(found[i].changed for i in (0, 1, 2))


def test_a_line_a_reviewer_already_decided_is_not_changed() -> None:
    # Made sung by hand since the run: the rules agree, nothing waits.
    cues = (sung(3, 9200, 10_500), cue(4, 12_000, 15_000, "v4"))
    found = {line.id: line for line in lines(cues, SEGMENTS, whole_songs=False)}
    assert not found[3].changed and not found[4].changed


def test_a_line_between_sung_lines_changes_only_where_songs_are_sung_whole() -> None:
    segments = (
        segment(0, 0, 3000, "singing"),
        segment(1, 3000, 6000),
        segment(2, 6000, 9000, "singing"),
        segment(3, 9000, 12_000, "singing"),
    )
    cues = (cue(1, 3000, 6000, "v1"),)
    assert not lines(cues, segments, whole_songs=False)[0].changed
    assert lines(cues, segments, whole_songs=True)[0].changed


def test_a_clock_reads_minutes_and_seconds() -> None:
    assert parse_clock("8:38") == 518_000
    assert parse_clock("0:55.4") == 55_400
    assert parse_clock("75") == 75_000


def test_a_line_whose_state_a_revision_changed_was_decided_and_is_not_changed() -> None:
    first = SimpleNamespace(cues=(sung(3, 9200, 10_500), cue(4, 12_000, 15_000, "v4")))
    now = SimpleNamespace(cues=(cue(3, 9200, 10_500, "v3"), cue(4, 12_000, 15_000, "v4")))
    assert decided([now, first]) == {3}
    found = lines(now.cues, SEGMENTS, whole_songs=False, decided_ids={3})
    assert not found[0].changed


def test_a_confirmed_line_is_decided_from_then_on(review_store) -> None:
    from localization.review_worker.cue_status import confirm, confirmed_key

    class Repo:
        store = review_store

        def optional_json(self, key):
            try:
                return json.loads(review_store.get_bytes(key, produced_by="test"))
            except ArtifactMissingError:
                return None

    project = SimpleNamespace(aweme_id="7001", generation=1, cues=(sung(3, 9200, 10_500),))
    assert confirm(Repo(), project, [3]) == {"3": SUNG}
    assert Repo().optional_json(confirmed_key("7001", 1)) == {"3": SUNG}
