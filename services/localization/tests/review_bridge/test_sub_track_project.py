"""A source_sub project through the review bridge: the subtitle is a track of its own, so
saving or revoicing the voice leaves it alone, and Studio styling of `sub-N` is kept."""

import pytest
from tests.review_bridge.test_service import command
from tests.support.review_project import project_inputs, put_sub_track

from localization.activities.cover_geometry import CoverGeometry
from localization.activities.review_project import OVERFLOW_REASON
from localization.review_bridge.repository import Repository
from localization.review_bridge.service import Service
from localization.review_bridge.visual import capture_visual, require_visual_only
from localization.review_worker.cover_relayout import relayout_one


@pytest.fixture
def sub_companion(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(review_store, spec, subs)
    builder._build(spec, dub, ingest, subs, "engine", track)
    repo = Repository(review_store, tmp_path / "review")
    repo.materialize("7001", 1)
    return Service(repo)


def current(service):
    return service.repo.current("7001", 1)[1]


def test_the_desk_gets_both_tracks(sub_companion):
    state = sub_companion.project("7001", 1)
    assert state["caption_mode"] == "source_sub"
    assert [(c["id"], c["text_zh"], c["status"]) for c in state["sub_cues"]] == [
        (0, "真没想到", "translated")
    ]
    assert state["cues"][0]["text_vi"] == "Xin chào" and not state["cues"][0]["mismatch"]


def test_saving_the_voice_leaves_the_subtitle_untouched(sub_companion):
    repo = sub_companion.repo
    before = current(sub_companion)
    result = sub_companion.save("7001", 1, 17, command(sub_companion, text="Lời đọc mới hẳn"))
    after = current(sub_companion)
    assert result["cues"][0]["text_vi"] == "Lời đọc mới hẳn"
    assert after.sub_cues == before.sub_cues and after.caption_mode == "source_sub"
    assert repo.read_asset(after.srt) == repo.read_asset(before.srt)
    assert b"L\xe1\xbb\x9di \xc4\x91\xe1\xbb\x8dc" not in repo.read_asset(after.srt)
    drawn = repo.read_asset(after.html).decode().split('id="cue-data"')[0]
    assert "Lời đọc mới hẳn" not in drawn and 'id="sub-0"' in drawn


def test_a_style_set_on_a_subtitle_in_studio_survives_every_revision(sub_companion, tmp_path):
    repo = sub_companion.repo
    folder = repo.folder("7001", 1)
    index = folder / "index.html"
    index.write_text(
        index.read_text().replace('id="sub-0"', 'id="sub-0" style="color:#123456;font-size:64px"')
    )
    style = {"sub-0": {"color": "#123456", "font-size": "64px"}}
    # saving the voice
    sub_companion.save("7001", 1, 17, command(sub_companion, text="Một lời đọc khác"))
    base = current(sub_companion)
    assert capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues) == style
    # saving the subtitle (a new text for the line)
    _, base, etag = repo.current("7001", 1)
    edited = base.sub_cues[0].model_copy(update={"text_vi": "Nội dung phụ đề đã sửa"})
    repo.activate(
        repo.prepare(
            base,
            base.cues,
            capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues),
            sub_cues=(edited,),
        ),
        etag,
    )
    base = current(sub_companion)
    assert capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues) == style
    assert "Nội dung phụ đề đã sửa" in repo.read_asset(base.srt).decode()
    # a revoice commits a revision the same way
    _, base, etag = repo.current("7001", 1)
    repo.activate(
        repo.prepare(
            base,
            base.cues,
            capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues),
            operation="revoice-test",
        ),
        etag,
    )
    base = current(sub_companion)
    assert capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues) == style
    assert base.sub_cues[0].text_vi == "Nội dung phụ đề đã sửa"
    # a cover relayout
    repo.materialize("7001", 1)
    assert relayout_one(repo, "7001", 1, CoverGeometry(offset_pct=None, width_pct=95)) is not None
    base = current(sub_companion)
    assert capture_visual(repo.read_asset(base.html), base.cues, base.sub_cues) == style
    assert 'id="sub-0" style="color:#123456;font-size:64px" class=' in repo.read_asset(
        base.html
    ).decode()


def test_studio_edits_other_than_style_are_still_refused(sub_companion):
    repo = sub_companion.repo
    base = current(sub_companion)
    html = repo.read_asset(base.html)
    styled = html.replace(b'id="sub-0" class=', b'id="sub-0" style="color:#123456" class=')
    require_visual_only(styled, html, base.cues, base.sub_cues)
    moved = html.replace(b'id="sub-0" class=', b'id="sub-0" style="left:3px" class=')
    with pytest.raises(ValueError, match="explicit import"):
        require_visual_only(moved, html, base.cues, base.sub_cues)


def test_a_line_that_stops_fitting_after_a_save_is_flagged_not_cut(sub_companion):
    repo = sub_companion.repo
    _, base, etag = repo.current("7001", 1)
    long = "Một dòng phụ đề mà người duyệt đã kéo dài quá hai dòng của khung hình. " * 6
    edited = base.sub_cues[0].model_copy(update={"text_vi": long.strip()})
    candidate = repo.prepare(base, base.cues, {}, sub_cues=(edited,))
    flagged = candidate.sub_cues[0]
    assert (flagged.status, flagged.reason, flagged.text_vi) == (
        "inferred",
        OVERFLOW_REASON,
        long.strip(),
    )
