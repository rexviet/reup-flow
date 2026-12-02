"""A caption never leaves the cover band: a line too long for it is shown as pages, cut
where the speaker pauses, one after another across the cue's own time."""

import re
from types import SimpleNamespace

from localization.activities.review_project import caption_pages, page_id, resolve_project
from localization.review_bridge.visual import apply_visual
from tests.support.review_project import project_inputs


def wrap(width: int):
    """Greedy word wrap at `width` characters: a stand-in for the measured font."""

    def lines(text: str) -> list[str]:
        out, current = [], ""
        for word in text.split():
            candidate = f"{current} {word}".strip()
            if current and len(candidate) > width:
                out.append(current)
                current = word
            else:
                current = candidate
        return out + ([current] if current else [])

    return lines


def cue(text, start=0, end=10_000, audio_start=None, audio_ms=None):
    return SimpleNamespace(
        text_vi=text,
        start_ms=start,
        end_ms=end,
        audio_start_ms=audio_start,
        audio_duration_ms=audio_ms,
    )


def test_a_caption_that_fits_is_one_page_over_the_whole_cue() -> None:
    assert caption_pages(cue("Xin chào bạn."), wrap(40), 2) == [(0, 10_000, ["Xin chào bạn."])]


def test_a_long_caption_breaks_its_lines_where_the_speaker_pauses() -> None:
    text = (
        "Tám vạn thì được, nhưng năm đầu phải sinh con. Con trai tôi ngoài ba mươi rồi. "
        "Được, cô ấy khỏe. Biết làm ruộng không? Nhà tôi nhiều ruộng."
    )
    pages = caption_pages(cue(text), wrap(50), 2)
    assert len(pages) > 1
    assert all(len(lines) <= 2 for _, _, lines in pages)
    # Every line ends where a sentence does: no sentence is cut across a line break.
    for _, _, lines in pages:
        assert all(re.search(r"[.!?]$", line) for line in lines)
    assert " ".join(line for _, _, lines in pages for line in lines) == text


def test_pages_follow_one_another_across_the_cue() -> None:
    text = "Một câu khá dài ở đây. " * 8
    pages = caption_pages(cue(text.strip(), start=1_000, end=9_000), wrap(30), 2)
    assert pages[0][0] == 1_000 and pages[-1][1] == 9_000
    assert all(a[1] == b[0] for a, b in zip(pages, pages[1:], strict=False))
    assert all(start < end for start, end, _ in pages)


def test_page_changes_follow_the_voice_not_the_silence_after_it() -> None:
    text = "Câu thứ nhất dài vừa phải. Câu thứ hai cũng dài vừa phải."
    # The voice is 2 s of a 10 s cue: the change falls inside the voice.
    pages = caption_pages(cue(text, audio_start=0, audio_ms=2_000), wrap(31), 1)
    assert len(pages) == 2 and pages[0][1] <= 2_000 and pages[1][1] == 10_000


def test_a_sentence_too_long_for_a_page_is_cut_at_its_commas() -> None:
    text = "Biết nấu ăn, biết làm ruộng, biết chăm con, biết giữ nhà, biết cả buôn bán."
    pages = caption_pages(cue(text), wrap(30), 1)
    assert all(len(lines) == 1 for _, _, lines in pages)
    assert [lines[0] for _, _, lines in pages][0].endswith(",")


def test_later_pages_have_their_own_ids_and_the_first_keeps_the_cue_id() -> None:
    assert [page_id(17, n) for n in range(3)] == ["cue-17", "cue-17-p2", "cue-17-p3"]


def test_a_studio_edit_of_a_caption_also_styles_its_later_pages() -> None:
    source = (
        b'<div id="cue-17" class="clip caption"></div>'
        b'<div id="cue-17-p2" class="clip caption"></div>'
        b'<div id="cue-170" class="clip caption"></div>'
    )
    out = apply_visual(source, {"cue-17": {"font-size": "40px"}}).decode()
    assert out.count('style="font-size:40px"') == 2
    assert '<div id="cue-170" class=' in out


def test_the_project_keeps_every_caption_inside_the_cover_band(review_store, tmp_path) -> None:
    text = " ".join(f"Đây là câu thoại số {n} của nhân vật trong phim." for n in range(12))
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path, text=text)
    ref = builder._build(spec, dub, ingest, subs, "engine")
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    html = review_store.get_bytes(manifest.html.key, produced_by="test").decode()
    # The default band on this 360 px frame: 299..349.
    boxes = re.findall(r"#cue-17(?:-p\d+)?\{[^}]*top:(\d+)px;height:(\d+)px\}", html)
    assert len(boxes) > 1
    assert all((int(top), int(height)) == (299, 50) for top, height in boxes)
    captions = re.findall(r'id="cue-17(?:-p\d+)?" class="clip caption"[^>]*>([^<]*)</div>', html)
    assert len(captions) == len(boxes)
    assert all(len(caption.split("\n")) <= 2 for caption in captions)
