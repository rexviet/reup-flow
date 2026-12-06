"""Saving subtitle lines from the desk: text and timing only, never a revoice, in the same
revision as any voice edit, and a line the reviewer lengthened past two lines is refused."""

import pytest
from tests.review_bridge.test_server import client_for
from tests.review_bridge.test_service import BatchDispatch

from localization.activities.review_project import OVERFLOW_REASON
from localization.review_bridge.models import CueEdit, SaveAndRevoice, SubEdit
from localization.review_bridge.repository import Conflict
from localization.review_bridge.server import ORIGIN
from localization.review_bridge.service import Service, SubEditRefused

LONG = "Một dòng phụ đề mà người duyệt đã kéo dài quá hai dòng của khung hình. " * 6


def command(service, *, subs=(), cues=(), request_id="sub-request-123456", state=None):
    state = state or service.project("7001", 1)
    return SaveAndRevoice(
        requestId=request_id,
        expectedRevision=state["revision"],
        headETag=state["headETag"],
        edits=tuple(CueEdit(cueId=17, **c) for c in cues),
        subEdits=tuple(SubEdit(subId=i, **s) for i, s in subs),
    )


def head(service):
    return service.repo.current("7001", 1)[1]


def sub(text, start_ms=187, end_ms=1062):
    return {"text": text, "start_ms": start_ms, "end_ms": end_ms}


async def test_a_subtitle_only_save_is_one_revision_and_revokes_nothing(sub_desk):
    dispatch = BatchDispatch()
    service = Service(sub_desk.repo, dispatch)
    before = head(service)
    result = await service.save_and_revoice(
        "7001", 1, command(service, subs=[(0, sub("Thật không ngờ!", 200, 1000))])
    )
    after = head(service)
    assert result["status"] == "saved" and result["cueIds"] == [] and not dispatch.started
    assert after.parent_revision_id == before.revision_id
    line = after.sub_cues[0]
    assert (line.text_vi, line.start_ms, line.end_ms) == ("Thật không ngờ!", 200, 1000)
    assert (line.status, line.reason) == ("translated", None)
    assert after.sub_cues[1] == before.sub_cues[1]
    assert after.cues == before.cues and after.mixed_audio == before.mixed_audio
    assert "Thật không ngờ!" in service.repo.read_asset(after.srt).decode()
    state = result["project"]
    assert state["caption_mode"] == "source_sub" and state["sub_cues"][0]["text_vi"] == line.text_vi


async def test_a_voice_edit_and_a_subtitle_edit_share_one_revision_and_one_revoice(sub_desk):
    dispatch = BatchDispatch()
    service = Service(sub_desk.repo, dispatch)
    before = head(service)
    result = await service.save_and_revoice(
        "7001",
        1,
        command(
            service,
            cues=[{"text": "Lời đọc mới", "start_ms": 0, "end_ms": 1000}],
            subs=[(1, sub("Dòng hai đã sửa", 1062, 1900))],
        ),
    )
    after = head(service)
    assert result["status"] == "accepted" and result["cueIds"] == [17]
    assert after.parent_revision_id == before.revision_id
    assert after.cues[0].text_vi == "Lời đọc mới" and after.sub_cues[1].text_vi == "Dòng hai đã sửa"
    assert len(dispatch.started) == 1 and dispatch.started[0][1] == [17]
    # The subtitle carries no trace of the voice text, and the voice none of the subtitle's.
    assert "Lời đọc mới" not in service.repo.read_asset(after.srt).decode()
    assert after.cues[0].text_vi != after.sub_cues[1].text_vi


async def test_a_voice_only_save_leaves_the_subtitle_lines_alone(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    before = head(service)
    await service.save_and_revoice(
        "7001", 1, command(service, cues=[{"text": "Chỉ giọng", "start_ms": 0, "end_ms": 1000}])
    )
    assert head(service).sub_cues == before.sub_cues


async def test_a_subtitle_save_on_an_old_revision_is_a_conflict(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    stale = command(service, subs=[(0, sub("Bản đầu tiên"))])
    await service.save_and_revoice("7001", 1, command(service, subs=[(0, sub("Bản thứ hai"))]))
    saved = head(service)
    with pytest.raises(Conflict):
        await service.save_and_revoice("7001", 1, stale)
    assert head(service) == saved


@pytest.mark.parametrize(
    "subs, why",
    [
        ([(9, sub("Không có dòng này"))], "Không có dòng"),
        ([(0, sub("Quá hết video", 187, 2001))], "sau khi video hết"),
        ([(0, sub("Chồng giờ", 187, 1500))], "chồng giờ"),
    ],
)
async def test_a_refused_subtitle_edit_saves_nothing_of_the_batch(sub_desk, subs, why):
    service = Service(sub_desk.repo, BatchDispatch())
    before = head(service)
    with pytest.raises(SubEditRefused, match=why):
        await service.save_and_revoice(
            "7001",
            1,
            command(
                service,
                subs=subs,
                cues=[{"text": "Không được lưu", "start_ms": 0, "end_ms": 1000}],
            ),
        )
    assert head(service) == before


async def test_a_voice_project_takes_no_subtitle_edit(companion):
    before = head(companion)
    with pytest.raises(SubEditRefused):
        await companion.save_and_revoice(
            "7001", 1, command(companion, subs=[(0, sub("Không có sub"))])
        )
    assert head(companion) == before


async def test_a_line_the_reviewer_lengthens_past_two_lines_is_refused(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    before = head(service)
    with pytest.raises(SubEditRefused, match="dài quá 2 dòng"):
        await service.save_and_revoice("7001", 1, command(service, subs=[(0, sub(LONG.strip()))]))
    assert head(service) == before


def flag_line_zero(service):
    """The project as a relayout leaves it: line 0 too long for its box, flagged, not cut."""
    repo = service.repo
    _, base, etag = repo.current("7001", 1)
    long = base.sub_cues[0].model_copy(update={"text_vi": LONG.strip()})
    repo.activate(repo.prepare(base, base.cues, {}, sub_cues=(long, base.sub_cues[1])), etag)
    flagged = head(service).sub_cues[0]
    assert (flagged.status, flagged.reason) == ("inferred", OVERFLOW_REASON)


async def test_a_flagged_line_saved_as_it_is_or_retimed_stays_flagged_and_is_accepted(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    flag_line_zero(service)
    unchanged = sub(LONG.strip())
    await service.save_and_revoice("7001", 1, command(service, subs=[(0, unchanged)]))
    await service.save_and_revoice(
        "7001", 1, command(service, subs=[(0, sub(LONG.strip(), 300, 1000))])
    )
    line = head(service).sub_cues[0]
    assert (line.text_vi, line.start_ms, line.status) == (LONG.strip(), 300, "inferred")
    assert line.reason == OVERFLOW_REASON


async def test_shortening_a_flagged_line_clears_the_flag(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    flag_line_zero(service)
    await service.save_and_revoice("7001", 1, command(service, subs=[(0, sub("Gọn hơn nhiều"))]))
    line = head(service).sub_cues[0]
    assert (line.text_vi, line.status, line.reason) == ("Gọn hơn nhiều", "translated", None)


async def test_a_line_removed_for_a_contact_is_restored_by_typing_a_translation(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    repo = service.repo
    _, base, etag = repo.current("7001", 1)
    gone = base.sub_cues[0].model_copy(
        update={"text_vi": "", "status": "unresolved", "reason": "contact removed"}
    )
    repo.activate(repo.prepare(base, base.cues, {}, sub_cues=(gone, base.sub_cues[1])), etag)
    await service.save_and_revoice("7001", 1, command(service, subs=[(0, sub("Đã dịch lại"))]))
    line = head(service).sub_cues[0]
    assert (line.status, line.reason, line.text_vi) == ("translated", None, "Đã dịch lại")


def test_a_save_with_nothing_in_it_is_refused():
    with pytest.raises(ValueError, match="nothing to save"):
        SaveAndRevoice(requestId="x" * 16, expectedRevision="a" * 32, headETag="e")


async def test_the_route_saves_subtitles_and_explains_a_refusal(sub_desk, tmp_path):
    async with client_for(sub_desk, tmp_path) as (client, csrf, _):
        headers = {"Origin": ORIGIN, "X-Review-CSRF": csrf}
        state = (await client.get("/api/project")).json()
        assert state["caption_mode"] == "source_sub" and len(state["sub_cues"]) == 2

        def body(text, request_id):
            return {
                "requestId": request_id,
                "expectedRevision": state["revision"],
                "headETag": state["headETag"],
                "subEdits": [{"subId": 0, "text": text, "start_ms": 187, "end_ms": 1062}],
            }

        refused = await client.post(
            "/api/revoice-batch", json=body(LONG.strip(), "route-request-0001"), headers=headers
        )
        assert refused.status_code == 422 and "dài quá 2 dòng" in refused.json()["error"]
        saved = await client.post(
            "/api/revoice-batch", json=body("Gọn gàng", "route-request-0002"), headers=headers
        )
        assert saved.status_code == 200 and saved.json()["status"] == "saved"
        assert saved.json()["project"]["sub_cues"][0]["text_vi"] == "Gọn gàng"
        stale = await client.post(
            "/api/revoice-batch", json=body("Bản cũ", "route-request-0003"), headers=headers
        )
        assert stale.status_code == 409
        empty = await client.post(
            "/api/revoice-batch",
            json={**body("x", "route-request-0004"), "subEdits": []},
            headers=headers,
        )
        assert empty.status_code == 422 and "error" in empty.json()


async def test_a_studio_style_on_a_subtitle_survives_a_subtitle_save(sub_desk):
    service = Service(sub_desk.repo, BatchDispatch())
    index = service.repo.folder("7001", 1) / "index.html"
    index.write_text(
        index.read_text().replace('id="sub-0"', 'id="sub-0" style="color:#123456;font-size:64px"')
    )
    await service.save_and_revoice("7001", 1, command(service, subs=[(0, sub("Chữ mới"))]))
    base = head(service)
    html = service.repo.read_asset(base.html).decode()
    assert 'id="sub-0" style="color:#123456;font-size:64px"' in html and "Chữ mới" in html
