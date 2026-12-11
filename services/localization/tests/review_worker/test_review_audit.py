"""The check a freshly dubbed project gets before anyone watches it: repeats lose their
extra voices, speech running into the next voice moves that line, sung lines are listed and
never counted as out of step."""

import array
import io
import wave

from localization.contracts.review_project import ReviewAsset, ReviewCue
from localization.review_bridge.models import mismatch
from localization.review_worker.review_audit import edited, needs_voice, plan, speech_ms

CLIP = ReviewAsset(key="review/a/g1/assets/" + "0" * 64 + ".wav", sha256="0" * 64)


def cue(id, start, end, text, *, voiced=True, audio_ms=None, stretch=1.0):
    duration = (end - start) if audio_ms is None else audio_ms
    return ReviewCue(
        id=id,
        source_segment_ids=(id,),
        start_ms=start,
        end_ms=end,
        text_vi=text,
        status="translated",
        clip=CLIP if voiced else None,
        spoken_text=text,
        audio_start_ms=start,
        audio_duration_ms=duration if voiced else 0,
        stretch_ratio=stretch,
        overflow_unresolved=False,
    )


def speech(table):
    return lambda c: table.get(c.id, c.audio_duration_ms)


def kinds(audit):
    return [n["kind"] for n in audit.notes]


def test_a_sung_line_is_not_out_of_step_but_a_line_typed_without_a_voice_is() -> None:
    sung = cue(1, 0, 1000, "Lời hát", voiced=False)
    assert not mismatch(sung)
    typed = sung.model_copy(update={"spoken_text": ""})
    assert mismatch(typed)
    blanked = sung.model_copy(update={"text_vi": ""})
    assert not mismatch(blanked)


def test_a_run_of_one_line_keeps_its_first_voice_and_its_caption_on_screen() -> None:
    cues = (
        [cue(1, 0, 1480, "Ồ.", audio_ms=480)]
        + [
            cue(i, 1480 + (i - 2) * 100, 1580 + (i - 2) * 100, "Ồ.", audio_ms=480)
            for i in range(2, 5)
        ]
        + [cue(9, 5000, 6000, "Đi thôi.")]
    )
    audit = plan(cues, speech({}), 10_000)
    assert {k: v[0] for k, v in audit.edits.items() if k != 1} == {2: "", 3: "", 4: ""}
    # The kept line stays up until the first removed copy, which shrank to its last 10 ms.
    assert audit.edits[1] == ("Ồ.", 0, 1570)
    assert kinds(audit) == ["fixed"]
    removed = edited(cues[1], *audit.edits[2])
    assert needs_voice(removed)  # its voice is dropped by the revoice


def test_a_line_said_again_after_a_pause_is_only_noted() -> None:
    cues = [cue(1, 0, 700, "Không quen."), cue(2, 1300, 2000, "Không quen.")]
    audit = plan(cues, speech({}), 5000)
    assert audit.edits == {} and kinds(audit) == ["check"]


def test_speech_into_the_next_voice_moves_the_next_line() -> None:
    cues = [
        cue(1, 0, 700, "Mẹ, tỉnh rồi!", audio_ms=1000),
        cue(2, 700, 2500, "Nó tỉnh rồi, đừng lo.", audio_ms=1500),
        cue(3, 4000, 5000, "Ừ."),
    ]
    audit = plan(cues, speech({1: 830}), 6000)
    assert audit.edits == {2: ("Nó tỉnh rồi, đừng lo.", 870, 2500)}
    assert kinds(audit) == ["fixed"]


def test_a_line_next_to_a_lone_sung_line_keeps_its_voice() -> None:
    cues = [cue(1, 0, 4000, "Bắt đầu lại.", voiced=False), cue(2, 4200, 5000, "Cô ấy đâu?")]
    assert plan(cues, speech({}), 6000).sung == []


def test_a_silent_tail_past_the_caption_is_cleared_not_moved() -> None:
    cues = [cue(1, 0, 700, "Ngon quá.", audio_ms=880), cue(2, 700, 1600, "Họ biết chưa?")]
    audit = plan(cues, speech({1: 610}), 3000)
    assert audit.edits == {} and audit.cleared == [1]


def test_an_overlap_with_no_room_is_noted_with_its_time() -> None:
    cues = [
        cue(1, 0, 400, "Chi viện khẩn cấp!", audio_ms=1000),
        cue(2, 400, 1000, "Năm giờ trước, bão cảm xúc ập đến.", audio_ms=1100),
        cue(3, 1000, 2000, "Tiếp."),
    ]
    audit = plan(cues, speech({1: 768, 2: 500}), 3000)
    assert audit.edits == {} and kinds(audit) == ["check"]
    assert 1 not in audit.cleared


def test_a_song_is_listed_with_any_voice_inside_it() -> None:
    cues = [
        cue(1, 0, 3000, "Lời một", voiced=False),
        cue(2, 3000, 6000, "Lời hai", voiced=False),
        cue(3, 6100, 8500, "Chẳng ngoảnh nhìn, bốn bóng hình."),
        cue(4, 9000, 12_000, "Lời ba", voiced=False),
    ]
    audit = plan(cues, speech({}), 13_000)
    assert kinds(audit) == ["info", "check"]
    assert "0:00–0:12" in audit.notes[0]["text"]


def test_a_lone_sung_line_is_listed_to_listen_to() -> None:
    audit = plan([cue(1, 0, 4000, "Bắt đầu lại.", voiced=False)], speech({}), 5000)
    assert kinds(audit) == ["check"] and "lời thoại" in audit.notes[0]["text"]


def test_the_speech_of_a_clip_ends_where_its_sound_does() -> None:
    rate = 1000
    samples = array.array("h", [8000] * 300 + [0] * 200)
    out = io.BytesIO()
    with wave.open(out, "wb") as clip:
        clip.setnchannels(1)
        clip.setsampwidth(2)
        clip.setframerate(rate)
        clip.writeframes(samples.tobytes())
    assert speech_ms(out.getvalue()) == 300


def test_a_short_line_dubbed_against_a_song_is_made_sung() -> None:
    cues = [
        cue(1, 0, 3000, "Không chỗ dựa.", voiced=False),
        cue(2, 3000, 6000, "Bật đèn.", voiced=False),
        cue(3, 6000, 9000, "Bật đèn, để họ nhìn rõ.", voiced=False),
        cue(4, 9400, 11_100, "Thì giây này cũng thuộc về tôi.", audio_ms=1500),
        cue(5, 17_000, 18_000, "Trời ơi!"),
    ]
    audit = plan(cues, speech({}), 20_000)
    assert audit.sung == [4]
    assert any("thành lời hát" in n["text"] for n in audit.notes)


def test_two_lines_sharing_a_sentence_are_noted_once_not_changed() -> None:
    """A stretch with no speech filled from the lines around it."""
    cues = [
        cue(31, 147600, 148800, "Yên tâm, tôi có cách."),
        cue(32, 148800, 156600, "Yên tâm, tôi có cách. Chúng ta đến đây làm gì?"),
        cue(33, 156600, 158000, "Chúng ta đến đây làm gì?"),
    ]
    audit = plan(cues, speech({}), 300_000)
    assert kinds(audit) == ["check", "check"]
    assert "2:27" in audit.notes[0]["text"] and "2:28" in audit.notes[0]["text"]
    assert audit.edits == {} and audit.sung == []


def test_a_sentence_said_again_after_a_pause_or_a_short_reply_is_not_an_echo() -> None:
    cues = [
        cue(1, 0, 4000, "Quản lý nói phong cách này không hợp với tôi. Sao cô cứ phải nghe lời?"),
        cue(2, 9000, 11000, "Sao cô cứ phải nghe lời?"),
        cue(3, 11500, 12000, "Ừ. Đi thôi."),
        cue(4, 12100, 12600, "Ừ. Về nhà."),
    ]
    assert plan(cues, speech({}), 20_000).notes == []


def test_auditing_a_project_reaches_its_plan() -> None:
    """The scan's entry point, on a project with nothing to fix: the notes come back
    without a revision being made."""
    import asyncio
    import types

    from localization.review_worker.review_audit import Auditor

    project = types.SimpleNamespace(
        localize_mode="full",
        cues=(cue(1, 0, 1000, "Xin chào."),),
        duration_ms=2000,
        revision_id="r1",
    )

    class Repo:
        def current(self, aweme, generation):
            return None, project, "etag"

        def local_state(self, *args):
            return None

        def read_asset(self, asset):
            raise AssertionError("an unchanged project reads no voice")

    record = asyncio.run(Auditor(Repo(), None, None).audit_one("a", 1))
    assert record == {"revision": "r1", "notes": [], "cleared": []}


def test_a_loud_voice_with_no_line_over_it_is_found() -> None:
    import numpy as np

    from localization.review_worker.review_audit import VOICED_RATE, voiced_without_line

    # Ten seconds: a voice from 1 s to 3 s under a line, and from 5 s to 8 s with none.
    samples = np.full(10 * VOICED_RATE, 1e-4, dtype=np.float32)
    samples[1 * VOICED_RATE : 3 * VOICED_RATE] = 0.3
    samples[5 * VOICED_RATE : 8 * VOICED_RATE] = 0.3
    found = voiced_without_line(samples, [cue(0, 1000, 3000, "a")])
    assert found == [(5000, 8000)]
    # A line over part of it leaves less than a second and a half: nothing to note.
    assert voiced_without_line(samples, [cue(0, 1000, 3000, "a"), cue(1, 5000, 6800, "b")]) == []


def test_only_words_count_not_cries() -> None:
    from localization.review_worker.review_audit import words_of

    assert words_of("啊啊啊啊 嗯") == ""
    assert words_of("yeah yeah oh") == ""
    assert words_of("妈妈若我没成为谁的偶像") == "妈妈若我没成为谁的偶像"
    assert words_of("Black glass, low bass") == "Black glass, low bass"
    # Made up on applause: not the video's language.
    assert words_of("Thank you.", "zh") == ""
    assert words_of("감사합니다.", "zh") == ""
    assert words_of("修车\ufffd车", "zh") == ""
    assert words_of("师兄回来了 师兄", "zh") == "师兄回来了 师兄"


def test_the_language_is_told_from_the_letters() -> None:
    from localization.review_worker.review_audit import written_in

    assert written_in("沒人看過他日記 how to join") == "zh"
    assert written_in("걱정 마세요 다음 달") == "ko"
    assert written_in("ノーゲーム 今日は") == "ja"
    assert written_in("yeah") is None
