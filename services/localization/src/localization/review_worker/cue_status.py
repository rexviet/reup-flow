"""What each line of a review project is now, read from its live revision only, beside what
the singing rules of today make of the run's own check.

A line's state is the live project's: sung (its original singing kept, no voice), dubbed,
or blank. The run's check is the transcript the run marked; today's rules are applied to
it again (`songs`). A line is `changed` when today's rules disagree with the run's check
and no revision of the project ever changed the line's state: no reviewer (nor the audit)
has decided it, so it waits for one. The words are not read again and the audio is not
asked again: a changed line is listened to before it is fixed. A reviewer who listened and
kept a line as it is confirms it (`--confirm`): the line is decided from then on.

    python -m localization.review_worker.cue_status AWEME GENERATION [--whole-songs]
        [--at M:SS ...] [--changed] [--confirm ID ...]

`--whole-songs` applies the rules of a collection whose songs are sung whole (see
`whole_song_collections`).
"""

import argparse
import json
from dataclasses import dataclass

from localization.activities.detect_singing import songs
from localization.activities.localizer_ports import read_transcript_document
from localization.config import load_settings
from localization.review_bridge.models import kept_original
from localization.review_bridge.repository import Repository
from localization.storage.object_store import ArtifactMissingError, ObjectStore

SUNG, DUBBED, BLANK = "hát", "lồng", "trống"
# How far from a line `--at` still finds it.
AT_TOLERANCE_MS = 1500


@dataclass(frozen=True)
class Line:
    id: int
    start_ms: int
    end_ms: int
    state: str
    text_vi: str
    source: str
    # The run's check and today's rules, or None when the run left no check for the line.
    checked: str | None
    rules: str | None
    # A revision since the first one changed the line's state.
    decided: bool = False

    @property
    def changed(self) -> bool:
        return (
            not self.decided
            and self.rules is not None
            and self.rules != self.checked
            and self.state == self.checked
        )


def state_of(cue) -> str:
    if not cue.text_vi.strip():
        return BLANK
    return SUNG if kept_original(cue) else DUBBED


def decided(revisions) -> set[int]:
    """The lines whose state differs between two revisions of a project."""
    states: dict[int, set[str]] = {}
    for project in revisions:
        for cue in project.cues:
            states.setdefault(cue.id, set()).add(state_of(cue))
    return {id for id, seen in states.items() if len(seen) > 1}


def confirmed_key(aweme: str, generation: int) -> str:
    return f"review/{aweme}/g{generation}/confirmed-lines.json"


def confirm(repo, project, ids) -> dict[str, str]:
    """Record that a reviewer listened to these lines and keeps them as they are now."""
    key = confirmed_key(project.aweme_id, project.generation)
    kept = repo.optional_json(key) or {}
    states = {cue.id: state_of(cue) for cue in project.cues}
    unknown = set(ids) - set(states)
    if unknown:
        raise SystemExit(f"no such lines: {sorted(unknown)}")
    kept.update({str(id): states[id] for id in ids})
    repo.store.put_bytes(key, json.dumps(kept).encode(), content_type="application/json")
    return kept


def revisions(repo, project):
    """The project and every revision before it."""
    out = [project]
    while out[-1].parent_revision_id is not None:
        out.append(repo.manifest(out[-1].aweme_id, out[-1].generation, out[-1].parent_revision_id))
    return out


def lines(cues, segments, *, whole_songs: bool, decided_ids=frozenset()) -> list[Line]:
    """Each cue with the segments it was made from: sung by a rule when all of them are."""
    by_id = {s.id: s for s in segments}
    sung = {s.id for s in segments if s.kind == "singing"}
    today = songs(segments, sung, whole_songs=whole_songs)
    out = []
    for cue in cues:
        made_from = [by_id[i] for i in cue.source_segment_ids if i in by_id]
        state = state_of(cue)
        checked = rules = None
        if made_from and state != BLANK:
            checked = SUNG if all(s.id in sung for s in made_from) else DUBBED
            rules = SUNG if all(s.id in today for s in made_from) else DUBBED
        out.append(
            Line(
                id=cue.id,
                start_ms=cue.start_ms,
                end_ms=cue.end_ms,
                state=state,
                text_vi=cue.text_vi,
                source=" ".join(s.text for s in made_from),
                checked=checked,
                rules=rules,
                decided=cue.id in decided_ids,
            )
        )
    return out


def clock(ms: int) -> str:
    return f"{ms // 60000}:{ms // 1000 % 60:02d}.{ms % 1000 // 100}"


def parse_clock(text: str) -> int:
    minutes, _, seconds = text.rpartition(":")
    return round((int(minutes or 0) * 60 + float(seconds)) * 1000)


def transcript_segments(store, aweme: str, generation: int):
    """The run's marked transcript, or its plain one when nothing was sung."""
    prefix = f"work/{aweme}/g{generation}/r0/"
    for name in ("transcript.singing.json", "transcript.json"):
        try:
            return read_transcript_document(store, prefix + name).segments
        except ArtifactMissingError:
            continue
    return ()


def report(
    repo,
    store,
    aweme: str,
    generation: int,
    *,
    whole_songs: bool,
    at=(),
    changed=False,
    project=None,
):
    if project is None:
        _, project, _ = repo.current(aweme, generation)
    kept = repo.optional_json(confirmed_key(aweme, generation)) or {}
    found = lines(
        project.cues,
        transcript_segments(store, aweme, generation),
        whole_songs=whole_songs,
        decided_ids=decided(revisions(repo, project)) | {int(id) for id in kept},
    )
    if at:
        found = [
            line
            for line in found
            if any(
                line.start_ms - AT_TOLERANCE_MS <= t <= line.end_ms + AT_TOLERANCE_MS for t in at
            )
        ]
    if changed:
        found = [line for line in found if line.changed]
    return project.revision_id, found


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("aweme")
    parser.add_argument("generation", type=int)
    parser.add_argument("--whole-songs", action="store_true")
    parser.add_argument("--at", nargs="*", default=(), type=parse_clock)
    parser.add_argument("--changed", action="store_true")
    parser.add_argument("--confirm", nargs="*", default=(), type=int)
    args = parser.parse_args(argv)
    store = ObjectStore.from_settings(load_settings())
    repo = Repository(store, None)
    if args.confirm:
        _, project, _ = repo.current(args.aweme, args.generation)
        print("confirmed", confirm(repo, project, args.confirm))
    revision, found = report(
        repo,
        store,
        args.aweme,
        args.generation,
        whole_songs=args.whole_songs,
        at=args.at,
        changed=args.changed,
    )
    print(f"{args.aweme} g{args.generation} revision {revision}")
    for line in found:
        flag = "  ĐỔI: quy tắc mới nói " + line.rules if line.changed else ""
        flag += "  (đã có người quyết)" if line.decided else ""
        print(
            f"{line.id}\t{clock(line.start_ms)}-{clock(line.end_ms)}\t{line.state}\t"
            f"{line.text_vi}\t| {line.source}{flag}"
        )


if __name__ == "__main__":
    main()
