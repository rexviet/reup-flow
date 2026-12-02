"""Read-only pass over projects awaiting review: cue and mismatch counts from HEAD, and
whether the local Studio folder holds unsaved edits. Never materializes anything."""

import logging

from localization.review_bridge.models import mismatch, only_overruns

log = logging.getLogger("review_worker.scan")

PENDING_SQL = """
SELECT r.aweme_id, r.generation, COALESCE(s.audit_cleared, '{}') AS cleared
  FROM localization.runs r
  LEFT JOIN localization.review_status s
    ON s.aweme_id = r.aweme_id AND s.generation = r.generation
 WHERE r.status IN ('ready_for_review', 'needs_human')
   AND r.project_key = 'review/' || r.aweme_id || '/g' || r.generation::text || '/head.json'
 ORDER BY r.aweme_id, r.generation
"""

UPSERT_SQL = """
INSERT INTO localization.review_status
  (aweme_id, generation, revision, cue_count, mismatch_count, dirty, checked_at)
VALUES (%(aweme)s, %(gen)s, %(revision)s, %(cues)s, %(mismatch)s, %(dirty)s, now())
ON CONFLICT (aweme_id, generation) DO UPDATE
   SET revision = EXCLUDED.revision, cue_count = EXCLUDED.cue_count,
       mismatch_count = EXCLUDED.mismatch_count, dirty = EXCLUDED.dirty,
       checked_at = now()
"""


def scan_one(repo, aweme: str, generation: int, cleared=()) -> dict:
    """`cleared`: lines the review check heard speak within their slot, whose voice file
    outlasts the caption only by silence; such a line alone is not out of step."""
    # Read-only and only known fields: a newer manifest field must not stop the scan.
    _, project, _ = repo.current(aweme, generation, tolerant=True)
    return {
        "aweme": aweme,
        "gen": generation,
        "revision": project.revision_id,
        "cues": len(project.cues),
        "mismatch": sum(
            1
            for cue in project.cues
            if mismatch(cue) and not (cue.id in cleared and only_overruns(cue))
        ),
        "dirty": repo.local_state(aweme, generation, project),
    }


def scan(conn, repo) -> int:
    """Returns how many projects were recorded; one broken project never stops the rest."""
    recorded = 0
    for row in conn.execute(PENDING_SQL).fetchall():
        try:
            cleared = set(row.get("cleared") or ())
            conn.execute(UPSERT_SQL, scan_one(repo, row["aweme_id"], row["generation"], cleared))
            recorded += 1
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "scan of %s/g%s failed: %s", row["aweme_id"], row["generation"], type(exc).__name__
            )
    return recorded
