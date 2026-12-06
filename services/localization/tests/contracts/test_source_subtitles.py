import json
from pathlib import Path

import pytest
from pydantic import ValidationError
from tests.support.review_project import project_inputs

from localization.activities.review_project import resolve_project
from localization.contracts import ReviewProjectManifest
from localization.contracts.models import LocalizationInput
from localization.contracts.source_subtitles import (
    SourceSubtitleLine,
    SourceSubtitlesRef,
    SourceSubtitleTrack,
    SubTrack,
    SubtitleScript,
    SubtitleScriptLine,
    SubtitleScriptRef,
)

FIXTURES = Path(__file__).parent.parent / "fixtures"
LEGACY_MANIFEST = FIXTURES / "review_manifest_legacy_voice_g3.json"
LABELS = FIXTURES / "sub_track_7404760082623319347" / "labels_0_25s.json"


def line(id=0, start=0, end=1000, text="原来在家也能做"):
    return dict(id=id, start_ms=start, end_ms=end, text_zh=text)


# -- the source track ---------------------------------------------------------


def test_a_line_must_end_after_it_starts():
    with pytest.raises(ValidationError, match="ends before it starts"):
        SourceSubtitleLine(**line(start=1000, end=1000))


def test_track_lines_are_numbered_from_zero_in_time_order_without_overlap():
    track = SourceSubtitleTrack(
        subtitle_key="work/7001/g1/r0/subtitles.json",
        lines=(SourceSubtitleLine(**line(0, 0, 1000)), SourceSubtitleLine(**line(1, 1000, 2500))),
    )
    assert [x.id for x in track.lines] == [0, 1]
    with pytest.raises(ValidationError, match="numbered"):
        SourceSubtitleTrack(subtitle_key="k", lines=(SourceSubtitleLine(**line(1, 0, 1000)),))
    with pytest.raises(ValidationError, match="overlap"):
        SourceSubtitleTrack(
            subtitle_key="k",
            lines=(
                SourceSubtitleLine(**line(0, 0, 1500)),
                SourceSubtitleLine(**line(1, 1000, 2500)),
            ),
        )


def test_an_empty_track_is_valid_and_means_no_source_subtitle():
    assert SourceSubtitleTrack(subtitle_key="k", lines=()).lines == ()


# -- the translated script ----------------------------------------------------


def test_script_line_status_rules_match_the_voice_lines():
    SubtitleScriptLine(id=0, text_vi="Sao cũng làm được tại nhà", status="translated", reason=None)
    SubtitleScriptLine(id=1, text_vi="", status="unresolved", reason="donation appeal removed")
    SubtitleScriptLine(id=2, text_vi="Dài quá", status="inferred", reason="caption longer than 2 lines")
    with pytest.raises(ValidationError):
        SubtitleScriptLine(id=3, text_vi="còn chữ", status="unresolved", reason="removed")
    with pytest.raises(ValidationError):
        SubtitleScriptLine(id=4, text_vi="", status="translated", reason=None)
    with pytest.raises(ValidationError):
        SubtitleScriptLine(id=5, text_vi="chữ", status="inferred", reason=None)
    with pytest.raises(ValidationError):
        SubtitleScriptLine(id=6, text_vi="chữ", status="translated", reason="not allowed")


def test_script_ids_must_be_unique():
    ok = SubtitleScriptLine(id=0, text_vi="a", status="translated", reason=None)
    with pytest.raises(ValidationError, match="twice"):
        SubtitleScript(lines=(ok, ok))


# -- what travels through the workflow ---------------------------------------


def test_sub_track_carries_both_refs_or_neither():
    SubTrack(source=None, script=None)
    SubTrack(
        source=SourceSubtitlesRef(key="work/7001/g1/r0/source-subtitles.json", line_count=12),
        script=SubtitleScriptRef(key="work/7001/g1/r0/subtitle-script.v1.json", version=1),
    )
    with pytest.raises(ValidationError, match="both or neither"):
        SubTrack(source=SourceSubtitlesRef(key="k", line_count=1), script=None)


# -- the manifest -------------------------------------------------------------


def test_a_manifest_written_before_the_sub_track_reads_as_a_voice_project():
    manifest = ReviewProjectManifest.model_validate_json(LEGACY_MANIFEST.read_text())
    assert manifest.caption_mode == "voice"
    assert manifest.sub_cues == ()
    assert len(manifest.cues) == 23


def _manifest_data(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    ref = builder._build(spec, dub, ingest, subs, None)
    _, manifest, _ = resolve_project(review_store, ref.project_key)
    return manifest.model_dump(mode="json")


def sub_cue(id=0, start=0, end=1000, vi="Không cần thêm nước"):
    return dict(
        id=id, start_ms=start, end_ms=end, text_zh="不用加一滴水", text_vi=vi,
        status="translated", reason=None,
    )  # fmt: skip


def test_a_voice_project_cannot_carry_sub_cues(review_store, tmp_path):
    data = _manifest_data(review_store, tmp_path)
    data["sub_cues"] = [sub_cue()]
    with pytest.raises(ValidationError, match="voice project"):
        ReviewProjectManifest.model_validate(data)


def test_a_source_sub_project_may_have_no_sub_cues_and_ids_are_unique(review_store, tmp_path):
    data = _manifest_data(review_store, tmp_path)
    data["caption_mode"] = "source_sub"
    assert ReviewProjectManifest.model_validate(data).sub_cues == ()
    data["sub_cues"] = [sub_cue(0, 0, 1000), sub_cue(0, 1000, 2000)]
    with pytest.raises(ValidationError, match="sub cue ids"):
        ReviewProjectManifest.model_validate(data)
    data["sub_cues"] = [sub_cue(0, 0, 1000), sub_cue(1, 1000, 2000)]
    assert len(ReviewProjectManifest.model_validate(data).sub_cues) == 2


def test_sub_cue_rules_match_the_voice_cue_rules(review_store, tmp_path):
    data = _manifest_data(review_store, tmp_path)
    data["caption_mode"] = "source_sub"
    data["sub_cues"] = [sub_cue(0, 2000, 1000)]
    with pytest.raises(ValidationError, match="ends before it starts"):
        ReviewProjectManifest.model_validate(data)
    bad = sub_cue()
    bad.update(status="unresolved", text_vi="còn chữ", reason="removed")
    data["sub_cues"] = [bad]
    with pytest.raises(ValidationError, match="unresolved"):
        ReviewProjectManifest.model_validate(data)


# -- the run input ------------------------------------------------------------


def test_the_run_input_defaults_to_no_sub_track():
    voice = ReviewProjectManifest.model_validate_json(LEGACY_MANIFEST.read_text()).voice
    raw = dict(
        aweme_id="7001", channel_id="c1", generation=1, video_key="source/7001.mp4",
        target_lang="vi", voice=voice.model_dump(mode="json"),
    )  # fmt: skip
    assert LocalizationInput.model_fields["sub_track"].default is False
    assert LocalizationInput.model_validate(raw).sub_track is False
    assert LocalizationInput.model_validate({**raw, "sub_track": True}).sub_track is True


# -- the hand-labelled ground truth -------------------------------------------


def test_the_hand_labels_form_a_valid_track_with_one_open_last_line():
    doc = json.loads(LABELS.read_text())
    labelled = doc["labelled_until_ms"]
    lines = doc["lines"]
    assert lines[-1]["end_ms"] is None, "the last line runs past the labelled range"
    closed = [dict(x) for x in lines if x["end_ms"] is not None]
    track = SourceSubtitleTrack(
        subtitle_key="work/7404760082623319347/g3/r0/subtitles.json",
        lines=tuple(SourceSubtitleLine(**x) for x in closed),
    )
    assert len(track.lines) == len(lines) - 1 == 12
    assert lines[-1]["start_ms"] < labelled
    # The line the evidence file misses is in the labels: it starts before 1 s.
    assert lines[0]["text_zh"] == "真没想到" and lines[0]["start_ms"] < 1000
    assert all(x["start_ms"] % doc["frame_interval_ms"] == 0 for x in lines)
