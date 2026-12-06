"""The project of a run that reads its subtitle as a track of its own: captions are the
subtitle cues, the source mask still covers the band, and a voice project is unchanged."""

import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities.cover_geometry import CoverGeometry
from localization.activities.layout_captions import caption_px, line_gap_px
from localization.activities.publish import PublishActivity
from localization.activities.review_project import (
    OVERFLOW_REASON,
    project_html,
    read_manifest,
    resolve_project,
)
from localization.config import DEFAULT_CAPTION_FONT
from localization.contracts import PublishRequest, ReviewSubCue, SubTrack
from localization.contracts.source_subtitles import SubtitleScriptLine
from tests.support.review_fakes import MemoryRuns, verdict
from tests.support.review_project import project_inputs, put_sub_track, real_sub_track

FIXTURES = Path(__file__).parent.parent / "fixtures"
MASK = re.compile(
    r'class="clip source-mask" data-start="([\d.]+)" data-duration="([\d.]+)" '
    r'data-track-index="1" style="([^"]+)"'
)


def real_voice_manifest():
    return read_manifest((FIXTURES / "review_manifest_legacy_voice_g3.json").read_bytes())


def real_sub_cues(track=None):
    source, script = real_sub_track()
    answers = {line.id: line for line in script.lines}
    return tuple(
        ReviewSubCue(
            id=line.id,
            start_ms=line.start_ms,
            end_ms=line.end_ms,
            text_zh=line.text_zh,
            text_vi=answers[line.id].text_vi,
            status=answers[line.id].status,
            reason=answers[line.id].reason,
        )
        for line in (track or source).lines
    )


def draw(manifest, **options) -> str:
    subtitles = SimpleNamespace(region=manifest.source_region, cues=[])
    return project_html(
        manifest.cues,
        manifest.video,
        manifest.mixed_audio,
        manifest.font,
        subtitles,
        manifest,
        font_path=DEFAULT_CAPTION_FONT,
        caption_color=manifest.caption_color,
        cover_color=manifest.cover_color,
        cover_opacity_pct=manifest.cover_opacity_pct,
        geometry=CoverGeometry.of(manifest),
        watermarks=manifest.watermarks,
        **options,
    ).decode()


def covers_the_whole_video(source: str, duration_ms: int) -> None:
    masks = MASK.findall(source)
    assert float(masks[0][0]) == 0
    assert float(masks[-1][0]) + float(masks[-1][1]) == pytest.approx(duration_ms / 1000)
    for before, after in zip(masks, masks[1:], strict=False):
        assert float(before[0]) + float(before[1]) == pytest.approx(float(after[0]))


def test_a_voice_project_is_drawn_byte_for_byte_as_before():
    manifest = real_voice_manifest()
    golden = (FIXTURES / "review_html_legacy_voice_g3.html").read_bytes()
    assert draw(manifest).encode() == golden
    assert draw(manifest, caption_mode="voice", sub_cues=()).encode() == golden


def test_the_real_subtitle_track_is_drawn_as_captions_of_its_own():
    manifest = real_voice_manifest()
    cues = real_sub_cues()
    source = draw(manifest, caption_mode="source_sub", sub_cues=cues)
    shown = [c for c in cues if c.text_vi]
    assert not re.search(r'id="cue-\d', source) and "hf-cue-" not in source
    assert "#cue-" not in source
    captions = re.findall(r'id="sub-(\d+)" class="clip caption"[^>]*>([^<]*)<', source)
    assert [int(i) for i, _ in captions] == [c.id for c in shown]
    # Three lines were removed for the contact they carry: nothing is drawn for them.
    assert len(captions) == 61 and len(cues) - len(shown) == 3
    assert all(text.count("\n") <= 1 for _, text in captions)
    for cue in shown:
        assert f'data-hf-id="hf-sub-{cue.id}"' in source
    # The mask covers the video without a break, over the lines and between them.
    covers_the_whole_video(source, manifest.duration_ms)
    # No caption box is taller than the cover or two lines of text.
    px = caption_px(manifest.height)
    limit = max(manifest.source_region.h, 2 * line_gap_px(px) + 8)
    box_heights = {
        int(h) for _, _, style in MASK.findall(source) for h in re.findall(r"height:(\d+)px", style)
    }
    assert max(box_heights) <= limit


def test_the_cover_still_shows_where_the_reader_missed_a_line():
    manifest = real_voice_manifest()
    cues = real_sub_cues()
    missed = cues[:20] + cues[21:]  # the reader found nothing at line 20
    source = draw(manifest, caption_mode="source_sub", sub_cues=missed)
    covers_the_whole_video(source, manifest.duration_ms)
    gap = (cues[20].start_ms / 1000, cues[20].end_ms / 1000)
    covering = [
        (float(s), float(s) + float(d)) for s, d, _ in MASK.findall(source)
    ]
    assert any(start <= gap[0] and end >= gap[1] for start, end in covering)


def test_a_video_without_a_subtitle_has_no_caption_and_keeps_its_cover():
    manifest = real_voice_manifest()
    source = draw(manifest, caption_mode="source_sub", sub_cues=())
    assert 'class="clip caption"' not in source and "hf-cue-" not in source
    assert 'class="clip source-mask"' in source
    covers_the_whole_video(source, manifest.duration_ms)
    data = json.loads(re.search(r'id="cue-data">(.*?)</script>', source, re.S).group(1))
    assert data["sub_cues"] == [] and len(data["cues"]) == len(manifest.cues)


def test_a_band_that_was_not_located_keeps_the_cover_with_or_without_lines():
    # `region is None` only means the band was not located, not that there is no subtitle:
    # the default box still covers the whole video, so no source text shows through.
    manifest = real_voice_manifest().model_copy(update={"source_region": None})
    for cues in ((), real_sub_cues()):
        source = draw(manifest, caption_mode="source_sub", sub_cues=cues)
        assert 'class="clip source-mask"' in source
        covers_the_whole_video(source, manifest.duration_ms)
    drawn = draw(manifest, caption_mode="source_sub", sub_cues=())
    assert 'class="clip caption"' not in drawn


def test_a_source_sub_project_is_built_from_its_track(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(review_store, spec, subs)
    ref = builder._build(spec, dub, ingest, subs, "engine", track)
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    assert manifest.caption_mode == "source_sub"
    assert [(c.id, c.text_zh, c.status) for c in manifest.sub_cues] == [
        (0, "真没想到", "translated")
    ]
    assert manifest.cues[0].text_vi == "Xin chào"
    html = review_store.get_bytes(manifest.html.key, produced_by="review_project").decode()
    srt = review_store.get_bytes(manifest.srt.key, produced_by="review_project").decode()
    drawn = html.split('id="cue-data"')[0]
    assert 'id="sub-0"' in drawn and "Không ngờ thật!" in drawn and "Xin chào" not in drawn
    assert "Không ngờ thật!" in srt and "Xin chào" not in srt
    assert "00:00:00,187 --> 00:00:01,062" in srt


def test_an_empty_track_builds_a_project_without_captions(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    ref = builder._build(spec, dub, ingest, subs, None, SubTrack())
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    assert manifest.caption_mode == "source_sub" and manifest.sub_cues == ()
    html = review_store.get_bytes(manifest.html.key, produced_by="review_project").decode()
    assert 'class="clip caption"' not in html and 'class="clip source-mask"' in html
    assert review_store.get_bytes(manifest.srt.key, produced_by="review_project") == b""


def test_a_track_read_from_another_band_or_missing_a_translation_is_refused(
    review_store, tmp_path
):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(review_store, spec, subs)
    raw = json.loads(review_store.get_bytes(track.source.key, produced_by="read_source_subtitles"))
    raw["subtitle_key"] = raw["subtitle_key"].replace("subtitles.json", "other-band.json")
    review_store.put_bytes(track.source.key, json.dumps(raw).encode())
    with pytest.raises(ValueError, match="another subtitle band"):
        builder._build(spec, dub, ingest, subs, None, track)
    two = put_sub_track(review_store, spec, subs, lines=2)
    answered = json.loads(review_store.get_bytes(two.script.key, produced_by="translate_subtitles"))
    answered["lines"] = answered["lines"][:1]
    review_store.put_bytes(two.script.key, json.dumps(answered).encode())
    with pytest.raises(ValueError, match="does not answer"):
        builder._build(spec, dub, ingest, subs, None, two)


def test_a_line_that_cannot_fit_two_lines_is_flagged_not_cut(review_store, tmp_path):
    long = "Đây là một câu phụ đề quá dài không thể nằm gọn trong hai dòng của khung. " * 6
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(
        review_store,
        spec,
        subs,
        vi={0: SubtitleScriptLine(id=0, text_vi=long.strip(), status="translated")},
    )
    ref = builder._build(spec, dub, ingest, subs, None, track)
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    cue = manifest.sub_cues[0]
    assert (cue.status, cue.reason, cue.text_vi) == ("inferred", OVERFLOW_REASON, long.strip())


async def publish(store, spec, ref):
    return await ActivityEnvironment().run(
        PublishActivity(store, MemoryRuns()).publish,
        spec,
        PublishRequest(
            outcome="ready_for_review",
            project_key=ref.project_key,
            verdict=verdict(),
        ),
    )


@pytest.mark.parametrize(
    "line",
    [
        SubtitleScriptLine(id=0, text_vi="", status="unresolved", reason="contact removed"),
        SubtitleScriptLine(id=0, text_vi="Gọi 0901234567", status="inferred", reason="a number"),
    ],
)
async def test_a_subtitle_that_needs_a_person_blocks_ready_for_review(
    review_store, tmp_path, line
):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(review_store, spec, subs, vi={0: line})
    ref = builder._build(spec, dub, ingest, subs, None, track)
    with pytest.raises(ApplicationError, match="requires human review"):
        await publish(review_store, spec, ref)


async def test_a_clean_subtitle_does_not_block_ready_for_review(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    ref = builder._build(spec, dub, ingest, subs, None, put_sub_track(review_store, spec, subs))
    result = await publish(review_store, spec, ref)
    assert result.project_key == ref.project_key


def test_a_word_wider_than_the_frame_is_flagged_and_drawn_not_refused(review_store, tmp_path):
    wide = "Liên hệ " + "x" * 200
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(
        review_store,
        spec,
        subs,
        vi={0: SubtitleScriptLine(id=0, text_vi=wide, status="translated")},
    )
    ref = builder._build(spec, dub, ingest, subs, None, track)
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    assert manifest.sub_cues[0].status == "inferred"
    assert manifest.sub_cues[0].reason == OVERFLOW_REASON
    html = review_store.get_bytes(manifest.html.key, produced_by="review_project").decode()
    assert wide in html


async def test_the_build_reports_what_in_the_subtitle_needs_a_person(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    clean = await ActivityEnvironment().run(
        builder.build_review_project_v2,
        spec,
        dub,
        ingest,
        subs,
        None,
        put_sub_track(review_store, spec, subs),
    )
    assert clean.sub_flags == ()
    removed = SubtitleScriptLine(id=0, text_vi="", status="unresolved", reason="contact removed")
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path, generation=2)
    flagged = await ActivityEnvironment().run(
        builder.build_review_project_v2,
        spec,
        dub,
        ingest,
        subs,
        None,
        put_sub_track(review_store, spec, subs, vi={0: removed}),
    )
    assert flagged.project_key.startswith("review/7001/g2/")
    assert len(flagged.sub_flags) == 1 and "[0]" in flagged.sub_flags[0]
