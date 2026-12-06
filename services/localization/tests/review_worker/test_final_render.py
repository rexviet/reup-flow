import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest
from psycopg.rows import dict_row, tuple_row
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from localization.activities.review_project import checksum
from localization.contracts import ReviewProjectManifest
from localization.review_worker import final_render
from localization.review_worker.final_render import (
    Cancelled,
    ClaimLost,
    claim,
    render_claimed,
    run_cli,
)
from localization.review_worker.version import REVIEW_PROTOCOL
from localization.storage.object_store import project_head_key
from tests.review_worker.conftest import RENDER_TABLES, worker_db
from tests.support.scratch_db import add_channel_collection

REV = "a" * 32


@pytest.fixture
def db():
    yield from worker_db(*RENDER_TABLES)


def ok_runner(content=b"mp4-bytes"):
    def runner(command, *, cwd, env, log_path, **_):
        Path(command[command.index("-o") + 1]).write_bytes(content)

    return runner


def test_two_workers_never_claim_the_same_row(db, cfg):
    db.approve("7001")
    db.approve("7002")
    one, two = db.worker(), db.worker()
    first, second, third = claim(one, cfg), claim(two, cfg), claim(one, cfg)
    assert {first["aweme_id"], second["aweme_id"]} == {"7001", "7002"}
    assert third is None
    assert first["claim"] != second["claim"] and first["attempts"] == 1


def test_a_row_without_a_matching_approval_is_never_claimed(db, cfg):
    db.queue("7001", 1, REV)  # no decision at all
    db.queue("7002", 1, REV)
    db.admin.execute(
        "INSERT INTO review_decisions (aweme_id, generation, decision) "
        "VALUES ('7002', 1, 'returned')"
    )
    db.approve("7003", 1, "b" * 32, queued=False)
    db.queue("7003", 1, "c" * 32)  # approved a different revision
    assert claim(db.worker(), cfg) is None
    db.approve("7001", 1, REV, queued=False)
    assert claim(db.worker(), cfg)["aweme_id"] == "7001"


def test_expired_lease_is_claimed_again_but_only_three_times(db, cfg):
    db.approve()
    conn = db.worker()
    for attempt in (1, 2, 3):
        row = claim(conn, cfg)
        assert row["attempts"] == attempt
        db.admin.execute(
            "UPDATE localization.final_renders SET lease_expires_at = now() - interval '1 min'"
        )
    assert claim(conn, cfg) is None
    stuck = db.render_row()
    assert stuck["state"] == "failed" and "3" in stuck["error"] and stuck["claim"] is None


def test_live_lease_is_not_claimed(db, cfg):
    db.approve()
    conn = db.worker()
    assert claim(conn, cfg) is not None
    assert claim(db.worker(), cfg) is None


def test_result_of_a_stale_claim_cannot_overwrite(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)

    def reclaimed(command, **kwargs):
        ok_runner()(command, **kwargs)
        db.admin.execute("UPDATE localization.final_renders SET claim = gen_random_uuid()")

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=reclaimed,
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "dropped" and after["state"] == "rendering" and after["final_key"] is None


def test_success_uploads_mp4_and_srt_for_the_approved_revision(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    folder_seen = []

    def runner(command, *, cwd, env, **kwargs):
        folder_seen.append(cwd)
        assert command[:3] == ["node", "/bin/hyperframes.mjs", "render"]
        assert command[command.index("-q") + 1] == "delivery"
        assert (cwd / "index.html").exists() and (cwd / "captions.srt").exists()
        assert not any(key.endswith(("SECRET", "KEY", "URL")) for key in env)
        ok_runner()(command, cwd=cwd, env=env, **kwargs)

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled, runner=runner
    )
    after = db.render_row()
    base = f"output/review/7001/g1/{revision}"
    assert outcome == "rendered" and after["state"] == "rendered"
    assert (after["final_key"], after["srt_key"]) == (base + ".mp4", base + ".srt")
    assert after["rendered_at"] is not None and after["claim"] is None
    assert repo.store.get_bytes(base + ".mp4", produced_by="t") == b"mp4-bytes"
    expected = repo.read_asset(repo.manifest("7001", 1, revision).srt)
    assert repo.store.get_bytes(base + ".srt", produced_by="t") == expected
    assert not folder_seen[0].exists()


def in_collection(db, aweme="7001", **settings) -> None:
    db.admin.row_factory = tuple_row  # the helper reads rows by position
    try:
        collection = add_channel_collection(db.admin, "chan", **settings)
    finally:
        db.admin.row_factory = dict_row
    db.admin.execute(
        "INSERT INTO videos (aweme_id, sec_user_id, create_time, status, collection_id) "
        "VALUES (%s, 'chan', now(), 'done', %s)",
        (aweme, collection),
    )


def speed_runner(seen):
    """The render writes `mp4-bytes`; the ffmpeg speed step (no `-o`) writes `sped` to its
    last argument, after checking it reads the render's output."""

    def runner(command, **kwargs):
        seen.append(command)
        if "-o" in command:
            ok_runner()(command, **kwargs)
            return
        src = Path(command[command.index("-i") + 1])
        assert src.read_bytes() == b"mp4-bytes"
        assert kwargs["cancelled"] is not None and callable(kwargs["renew"])
        Path(command[-1]).write_bytes(b"sped")

    return runner


def test_render_speed_uploads_the_sped_video_and_a_rescaled_srt(
    db, cfg, project, cancelled, monkeypatch
):
    repo, revision = project
    in_collection(db, render_speed_pct=150)
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    monkeypatch.setattr(final_render.posters, "find_ffmpeg", lambda _: "/opt/ffmpeg")
    posters_of = []
    monkeypatch.setattr(
        final_render, "_upload_poster", lambda store, video, key, work: posters_of.append(
            video.read_bytes()
        ),
    )  # fmt: skip
    seen: list[list[str]] = []
    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=speed_runner(seen),
    )  # fmt: skip
    assert outcome == "rendered", db.render_row()["error"]
    assert len(seen) == 2 and seen[1][0] == "/opt/ffmpeg"
    assert "setpts=PTS/1.5,fps=25" in seen[1] and "atempo=1.5" in seen[1]
    base = f"output/review/7001/g1/{revision}"
    assert repo.store.get_bytes(base + ".mp4", produced_by="t") == b"sped"
    assert posters_of == [b"sped"]
    original = repo.read_asset(repo.manifest("7001", 1, revision).srt).decode()
    uploaded = repo.store.get_bytes(base + ".srt", produced_by="t").decode()
    assert uploaded == final_render.render_speed.rescale_srt(original, 150, 2000 * 100 // 150)
    assert uploaded != original and "-->" in uploaded


@pytest.mark.parametrize("pct", [None, 100])
def test_no_render_speed_or_100_uploads_the_render_unchanged(db, cfg, project, cancelled, pct):
    repo, revision = project
    in_collection(db, render_speed_pct=pct)
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    seen: list[list[str]] = []
    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=speed_runner(seen),
    )  # fmt: skip
    base = f"output/review/7001/g1/{revision}"
    assert outcome == "rendered" and len(seen) == 1
    assert repo.store.get_bytes(base + ".mp4", produced_by="t") == b"mp4-bytes"
    expected = repo.read_asset(repo.manifest("7001", 1, revision).srt)
    assert repo.store.get_bytes(base + ".srt", produced_by="t") == expected


def test_a_failed_speed_step_goes_through_the_render_retry(
    db, cfg, project, cancelled, monkeypatch
):
    repo, revision = project
    in_collection(db, render_speed_pct=200)
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    monkeypatch.setattr(final_render.posters, "find_ffmpeg", lambda _: None)
    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=ok_runner(),
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "queued" and after["state"] == "queued"
    assert "ffmpeg" in after["error"]
    assert not repo.store.exists(f"output/review/7001/g1/{revision}.mp4")


def test_cancel_during_the_speed_step_requeues(db, cfg, project, cancelled, monkeypatch):
    repo, revision = project
    in_collection(db, render_speed_pct=150)
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    monkeypatch.setattr(final_render.posters, "find_ffmpeg", lambda _: "/opt/ffmpeg")

    def runner(command, **kwargs):
        if "-o" in command:
            ok_runner()(command, **kwargs)
        else:
            cancelled.set()
            raise Cancelled()

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled, runner=runner
    )
    assert outcome == "queued" and db.render_row()["attempts"] == 0
    assert not repo.store.exists(f"output/review/7001/g1/{revision}.mp4")


def test_head_changed_after_approval_fails_without_rendering(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, "f" * 32)  # approval refers to a revision that is not HEAD
    conn = db.worker()
    row = claim(conn, cfg)
    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=lambda *a, **k: pytest.fail("must not render"),
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "failed" and after["state"] == "failed"
    assert "duyệt lại bản mới" in after["error"]
    assert revision != "f" * 32


def test_returned_decision_drops_the_result(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)

    def returned(command, **kwargs):
        ok_runner()(command, **kwargs)
        db.admin.execute(
            "UPDATE review_decisions SET decision = 'returned', approved_revision = NULL"
        )

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=returned,
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "dropped" and after["state"] == "failed" and after["final_key"] is None


def test_temp_directory_is_removed_when_the_render_fails(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)

    def boom(command, **kwargs):
        raise RuntimeError("chrome crashed")

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled, runner=boom
    )
    after = db.render_row()
    assert outcome == "queued" and after["state"] == "queued" and "chrome crashed" in after["error"]
    assert list(cfg.work_root.iterdir()) == []


def test_third_failed_attempt_stops_for_good(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()

    def boom(command, **kwargs):
        raise RuntimeError("no luck")

    outcomes = []
    for _ in range(4):
        row = claim(conn, cfg)
        if row is None:
            break
        outcomes.append(
            render_claimed(
                row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
                runner=boom,
            )
        )  # fmt: skip
    assert outcomes == ["queued", "queued", "failed"]
    assert db.render_row()["state"] == "failed"


def test_cancel_returns_the_row_to_the_queue_and_gives_the_attempt_back(
    db, cfg, project, cancelled
):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)

    def interrupted(command, **kwargs):
        raise Cancelled()

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=interrupted,
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "queued" and after["state"] == "queued" and after["attempts"] == 0
    assert after["claim"] is None
    assert list(cfg.work_root.iterdir()) == []


def heartbeat_of(db, name, info, *, age="0 seconds"):
    db.admin.execute(
        "INSERT INTO localization.host_workers (name, seen_at, info) "
        "VALUES (%s, now() - %s::interval, %s)",
        (name, age, Jsonb(info)),
    )


def test_an_outdated_worker_leaves_renders_to_the_newer_one(db, cfg, caplog, monkeypatch):
    monkeypatch.setattr(final_render, "_held_back_for", None)
    db.approve()
    heartbeat_of(db, "review-worker", {"protocol": REVIEW_PROTOCOL + 1})
    conn = db.worker()
    with caplog.at_level("WARNING", logger="review_worker.render"):
        assert claim(conn, cfg) is None
        assert claim(conn, cfg) is None
    assert db.render_row()["state"] == "queued"
    held = [r.getMessage() for r in caplog.records if "not claiming" in r.getMessage()]
    assert len(held) == 1 and f"protocol {REVIEW_PROTOCOL + 1}" in held[0]
    # Once that worker stops beating (or this machine is updated), this one claims again.
    db.admin.execute("UPDATE localization.host_workers SET seen_at = now() - interval '3 min'")
    assert claim(conn, cfg)["aweme_id"] == "7001"


def test_an_older_or_legacy_heartbeat_does_not_hold_back_claiming(db, cfg, monkeypatch):
    monkeypatch.setattr(final_render, "_held_back_for", None)
    db.approve()
    heartbeat_of(db, "render-worker-win", {"disk_free_bytes": 1})  # before protocols existed
    heartbeat_of(db, "review-worker", {"protocol": REVIEW_PROTOCOL})
    heartbeat_of(db, "old-box", {"protocol": REVIEW_PROTOCOL + 5}, age="10 minutes")
    assert claim(db.worker(), cfg)["aweme_id"] == "7001"


def head_with_unknown_field(repo):
    """Make HEAD a revision whose manifest carries a field this code does not know, as a
    newer checkout would write it; returns the new revision."""
    head, project, etag = repo.current("7001", 1)
    revision = "e" * 32
    raw = json.loads(project.model_dump_json())
    raw.update(revision_id=revision, parent_revision_id=project.revision_id, future_field="x")
    data = json.dumps(raw).encode()
    key = f"review/7001/g1/r{revision}/manifest.json"
    repo.store.put_immutable_bytes(key, data)
    new_head = head.model_copy(
        update={"revision_id": revision, "manifest_key": key, "manifest_sha256": checksum(data)}
    )
    repo.store.compare_and_swap(
        project_head_key("7001", 1), new_head.model_dump_json().encode(), etag
    )
    return revision


def test_a_manifest_with_an_unknown_field_still_renders(db, cfg, project, cancelled):
    repo, _ = project
    revision = head_with_unknown_field(repo)
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)
    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled,
        runner=ok_runner(),
    )  # fmt: skip
    after = db.render_row()
    assert outcome == "rendered" and after["state"] == "rendered", after["error"]
    assert after["final_key"] == f"output/review/7001/g1/{revision}.mp4"


def test_writing_paths_still_reject_an_unknown_manifest_field(project):
    repo, _ = project
    revision = head_with_unknown_field(repo)
    # The bridge edits from `current()` / `manifest()` without `tolerant`: those refuse it, so
    # a field this code does not know is never silently dropped from a new revision.
    with pytest.raises(ValidationError, match="extra_forbidden|Extra inputs"):
        repo.current("7001", 1)
    with pytest.raises(ValidationError, match="extra_forbidden|Extra inputs"):
        repo.manifest("7001", 1, revision)
    key = f"review/7001/g1/r{revision}/manifest.json"
    raw = json.loads(repo.store.get_bytes(key, produced_by="t"))
    with pytest.raises(ValidationError):
        ReviewProjectManifest.model_validate(raw)
    assert repo.manifest("7001", 1, revision, tolerant=True).revision_id == revision


def cli(script: str, tmp_path, **kwargs):
    params = dict(
        cwd=tmp_path, env={"PATH": os.environ["PATH"]}, log_path=tmp_path / "log",
        timeout_s=30, renew_every_s=3600, renew=lambda: True, cancelled=threading.Event(),
    )  # fmt: skip
    params.update(kwargs)
    run_cli([sys.executable, "-c", script], **params)


SPAWNS_CHILD = (
    "import subprocess,sys,time;"
    "c=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']);"
    "print(c.pid,flush=True);time.sleep(60)"
)


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def test_timeout_kills_the_whole_process_group(tmp_path):
    with pytest.raises(TimeoutError):
        cli(SPAWNS_CHILD, tmp_path, timeout_s=2)
    child = int((tmp_path / "log").read_text().split()[0])
    time.sleep(0.5)
    assert not alive(child)


def test_lost_lease_and_cancellation_stop_the_render(tmp_path):
    with pytest.raises(ClaimLost):
        cli("import time;time.sleep(60)", tmp_path, renew_every_s=0, renew=lambda: False)
    event = threading.Event()
    threading.Timer(1, event.set).start()
    with pytest.raises(Cancelled):
        cli("import time;time.sleep(60)", tmp_path, cancelled=event)


def test_non_zero_exit_reports_the_log_tail(tmp_path):
    with pytest.raises(RuntimeError, match="mã 3.*boom"):
        cli("import sys;print('boom');sys.exit(3)", tmp_path)


def test_disk_threshold(tmp_path):
    assert final_render.disk_ok(tmp_path, 0)[0] is True
    assert final_render.disk_ok(tmp_path, 10**9)[0] is False


def test_cancel_before_the_upload_requeues_instead_of_uploading(db, cfg, project, cancelled):
    repo, revision = project
    db.approve("7001", 1, revision)
    conn = db.worker()
    row = claim(conn, cfg)

    def runner(command, **kwargs):
        ok_runner()(command, **kwargs)
        cancelled.set()

    outcome = render_claimed(
        row, conn=conn, store=repo.store, repo=repo, cfg=cfg, cancelled=cancelled, runner=runner
    )
    after = db.render_row()
    assert outcome == "queued" and after["state"] == "queued" and after["attempts"] == 0
    assert not repo.store.exists(f"output/review/7001/g1/{revision}.mp4")


def test_session_reopens_a_dropped_connection_once():
    import psycopg

    class Conn:
        def __init__(self, fail):
            self.fail, self.closed, self.broken = fail, False, False

        def close(self):
            self.closed = True

        def execute(self, sql, params=None):
            if self.fail:
                raise psycopg.OperationalError("server closed the connection")
            return sql

    made = []

    def connect():
        made.append(Conn(fail=len(made) == 0))
        return made[-1]

    session = final_render.Session(connect)
    assert session.execute("select 1") == "select 1"
    assert len(made) == 2

    def always_down():
        return Conn(fail=True)

    with pytest.raises(psycopg.OperationalError):
        final_render.Session(always_down).execute("select 1")


def test_children_left_behind_by_a_finished_renderer_are_killed(tmp_path):
    script = (
        "import subprocess,sys;"
        "c=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']);"
        "print(c.pid,flush=True)"
    )
    cli(script, tmp_path)
    child = int((tmp_path / "log").read_text().split()[0])
    time.sleep(0.3)
    assert not alive(child)


def test_progress_line_reads_the_latest_stage_through_bars_and_carriage_returns(tmp_path):
    log = tmp_path / "render.log"
    log.write_text(
        "[INFO] Compiled composition metadata {}\n"
        "  ██░░  10%  Extracting video frames\r"
        "  ███░  35%  Capturing frames\x1b[0K\r\n"
        '[INFO] [Render:trace] {"phase":"capture","status":"checkpoint"}\n',
        encoding="utf-8",
    )
    assert final_render.progress_line(log) == "35% Capturing frames"
    assert final_render.progress_line(tmp_path / "missing.log") is None
    (tmp_path / "empty.log").write_text("[INFO] starting\n")
    assert final_render.progress_line(tmp_path / "empty.log") is None


def test_run_cli_reports_each_new_stage_once(tmp_path):
    script = (
        "import sys,time\n"
        "e='10%  Extracting video frames'\n"
        "for p in (e, e, '60%  Encoding'):\n"
        "    sys.stdout.write('  ## '+p+'\\r'); sys.stdout.flush(); time.sleep(1.2)\n"
    )
    seen = []
    cli(script, tmp_path, progress=seen.append, progress_every_s=0)
    assert seen == ["10% Extracting video frames", "60% Encoding"]
