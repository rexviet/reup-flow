"""Step 4b: lines are broken and sized with the caption font, a caption is shown while
its line is spoken, the cover is the burned-in subtitle grown by 6%, and the stored spec
carries the script version and the audio hash it was made for."""

import base64
import hashlib
import unicodedata
from pathlib import Path

import boto3
import pytest
from moto import mock_aws
from pydantic import ValidationError
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities import layout_captions as layout_module
from localization.activities.cover_geometry import CoverGeometry, place_cover_region
from localization.activities.layout_captions import (
    BOX_PADDING,
    FONT_SIZES,
    MIN_BOX_HEIGHT,
    FontMeter,
    LayoutCaptionsActivity,
    caption_box_for,
    fit,
    fit_at_size,
    grow_cover,
    safe_zone,
    split_to_fit,
)
from localization.activities.script_document import script_key
from localization.activities.synthesize import META_TEXT, Synthesizer
from localization.config import DEFAULT_CAPTION_FONT
from localization.contracts import (
    BBox,
    Caption,
    CollectionSnapshot,
    DubbedAudio,
    DubSegment,
    DubSegmentsDocument,
    EditSpec,
    IngestResult,
    LocalizationInput,
    LocalizedScriptRef,
    SubtitleTrack,
)
from localization.contracts.spec_hash import spec_sha256
from localization.storage.object_store import ObjectStore, work_key
from tests.support.inputs import make_input
from tests.support.tts_fakes import FakeTts, put_script, segment

SPEC = make_input()
FONT = str(DEFAULT_CAPTION_FONT)
AUDIO_SHA = "b" * 64
VIDEO_MS = 20_000
BOX_W = 1000
MAX_W = BOX_W * (1 - 2 * BOX_PADDING)

meter = FontMeter(FONT)
BURNED_IN = BBox(x=40, y=1500, w=1000, h=100)


@pytest.fixture
def store():
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket="reup-media")
        client.put_object(Bucket="reup-media", Key="source/7001.mp4", Body=b"video-bytes")
        yield ObjectStore(client, "reup-media")


def ingest(*, width: int = 1080, height: int = 1920) -> IngestResult:
    return IngestResult(
        vocals_key=work_key("7001", 0, "vocals.wav"),
        bgm_key=work_key("7001", 0, "bgm.wav"),
        duration_ms=VIDEO_MS,
        width=width,
        height=height,
        fps=30,
    )


def lines_fit(lines, size: int, max_width: float = MAX_W) -> bool:
    return all(meter.width(line, size) <= max_width for line in lines)


# --- line breaking and size ------------------------------------------------------


def test_a_short_line_is_one_line_at_the_largest_size() -> None:
    fitted = fit("Xin chào các bạn", meter, MAX_W)
    assert fitted is not None
    assert fitted.lines == ("Xin chào các bạn",)
    assert fitted.size == FONT_SIZES[0]


@pytest.mark.parametrize("width", [496, 304, 920])
def test_fixed_font_wraps_long_vietnamese_without_shrinking(width):
    text = "Vai người chẳng có bao nhiêu thịt, ba lớp mỡ bụng thì có thừa. Cậu cứ yên tâm."
    fitted = fit_at_size(text, meter, width)
    assert " ".join(fitted.lines) == text
    assert fitted.size == 20
    assert all(meter.width(line, fitted.size) <= width for line in fitted.lines)


LONG_LINE = (
    "Hôm nay chúng ta sẽ cùng nhau học cách nấu một nồi phở bò thật ngon tại nhà "
    "cho cả gia đình cùng thưởng thức vào bữa tối cuối tuần"
)


def test_captions_have_one_fixed_size_and_line_gap() -> None:
    assert FONT_SIZES == (20,)
    assert layout_module.LINE_HEIGHT * 20 == 28
    assert layout_module.STROKE_PX == 4


def test_a_longer_line_takes_two_lines_at_the_fixed_size() -> None:
    assert meter.width(LONG_LINE, 20) > MAX_W
    fitted = fit(LONG_LINE, meter, MAX_W)
    assert fitted is not None
    assert len(fitted.lines) == 2
    assert fitted.size == 20
    assert " ".join(fitted.lines) == LONG_LINE
    assert lines_fit(fitted.lines, fitted.size)


def test_the_two_lines_are_balanced() -> None:
    fitted = fit(LONG_LINE, meter, MAX_W)
    assert fitted is not None
    first, second = (meter.width(line, fitted.size) for line in fitted.lines)
    assert abs(first - second) < 0.35 * max(first, second)


def test_a_line_that_does_not_fit_in_two_lines_is_not_fitted_at_all() -> None:
    assert fit("từ " * 200, meter, MAX_W) is None


def test_a_long_line_becomes_cues_that_each_fit_and_say_it_all_in_order() -> None:
    words = ("Chúng ta cùng đi qua cánh đồng lúa chín vàng dưới nắng chiều " * 3).split()
    pieces = split_to_fit(" ".join(words), meter, MAX_W)
    assert len(pieces) > 1
    for piece in pieces:
        assert len(piece.lines) <= 2
        assert lines_fit(piece.lines, piece.size)
    assert [w for p in pieces for line in p.lines for w in line.split()] == words


def test_a_single_word_wider_than_the_box_is_kept_whole_at_the_smallest_size() -> None:
    pieces = split_to_fit("a " + "x" * 200 + " b", meter, MAX_W)
    assert [p.lines for p in pieces if "x" * 200 in p.lines[0]] == [("x" * 200,)]
    assert all(p.size == FONT_SIZES[-1] for p in pieces if "x" * 200 in p.lines[0])
    assert [w for p in pieces for line in p.lines for w in line.split()] == [
        "a",
        "x" * 200,
        "b",
    ]


# --- the cover -------------------------------------------------------------------


def test_the_cover_is_the_text_box_plus_a_thin_margin_on_each_side() -> None:
    grown = grow_cover(BBox(x=100, y=1500, w=800, h=100), 1080, 1920)
    assert (grown.x, grown.y, grown.w, grown.h) == (95, 1495, 810, 110)  # 5 px, not a percentage


def test_a_narrow_burned_in_line_gets_a_cover_wide_enough_for_a_longer_caption() -> None:
    # 200 px of text, centred at x=540: widened to 60% of the frame around the same centre.
    grown = grow_cover(BBox(x=440, y=1500, w=200, h=60), 1080, 1920)
    assert (grown.x, grown.w) == (216, 648)
    assert grown.x + grown.w / 2 == 540
    assert (grown.y, grown.h) == (1495, 70)  # the height is not touched


def test_widening_a_narrow_cover_near_an_edge_keeps_it_inside_the_frame() -> None:
    grown = grow_cover(BBox(x=20, y=1500, w=150, h=60), 1080, 1920)
    assert (grown.x, grown.w) == (0, 648)
    grown = grow_cover(BBox(x=900, y=1500, w=150, h=60), 1080, 1920)
    assert grown.x + grown.w == 1080 and grown.w == 648


def test_a_line_wider_than_the_minimum_is_not_widened() -> None:
    assert grow_cover(BBox(x=100, y=1500, w=700, h=60), 1080, 1920).w == 710


def test_the_cover_never_leaves_the_frame() -> None:
    grown = grow_cover(BBox(x=0, y=1850, w=1080, h=70), 1080, 1920)
    assert grown.x == 0 and grown.x + grown.w == 1080
    assert grown.y + grown.h == 1920


def test_no_burned_in_subtitle_means_no_cover_and_captions_in_the_safe_zone() -> None:
    zone = safe_zone(1080, 1920)
    assert zone.x >= 0 and zone.x + zone.w <= 1080
    assert zone.y >= 1920 * 0.5 and zone.y + zone.h <= 1920


# --- the activity ----------------------------------------------------------------


async def stage(
    store: ObjectStore,
    texts: list[str],
    *,
    slot_ms: int = 2000,
    region: BBox | None = BURNED_IN,
    script_version: int = 2,
    spoken: dict[int, str] | None = None,
    seconds_per_char: float = 0.05,
):
    """A script, real clips (through the synthesizer, so they carry the metadata the
    renderer's audio was made from), and a dub segments document over them."""
    segments = [segment(i, t, slot_ms=slot_ms, start_ms=i * 3000) for i, t in enumerate(texts)]
    key = put_script(store, segments, version=script_version)
    tts = FakeTts(seconds_per_char=seconds_per_char)
    synth = Synthesizer(store, tts, model="tts-1")
    doc_segments = []
    for seg in segments:
        said = (spoken or {}).get(seg.id, seg.text_vi)
        clip = await synth.clip(SPEC.voice, "eng", said)
        doc_segments.append(
            DubSegment(
                id=seg.id,
                text_vi=said,
                tts_key=clip.key,
                duration_ms=clip.duration_ms,
                stretch_ratio=1.0,
                overflow_unresolved=False,
            )
        )
    segments_key = work_key("7001", 1, "dub-segments.json")
    document = DubSegmentsDocument(
        aweme_id="7001", script_version=script_version, segments=tuple(doc_segments)
    )
    store.put_bytes(segments_key, document.model_dump_json().encode())
    ref = LocalizedScriptRef(script_key=key, version=script_version)
    dub = DubbedAudio(
        audio_key=work_key("7001", 1, "dubbed.wav"),
        audio_sha256=AUDIO_SHA,
        script_key=key,
        script_version=script_version,
        segments_key=segments_key,
    )
    return ref, SubtitleTrack(subtitle_key=work_key("7001", 0, "subs.json"), region=region), dub


def layout(store: ObjectStore) -> LayoutCaptionsActivity:
    return LayoutCaptionsActivity(store, font_path=FONT, cover_color="#101010", cover_opacity=0.92)


async def run(store, ref, subs, dub, *, prep=None, round: int = 1, spec=SPEC):
    ref_out = await ActivityEnvironment().run(
        layout(store).layout_captions, spec, ref, subs, prep or ingest(), dub, round
    )
    stored = EditSpec.model_validate_json(store.get_bytes(ref_out.spec_key, produced_by="test"))
    return ref_out, stored


async def test_the_spec_is_stored_under_the_round_and_carries_what_it_was_made_for(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào", "Tạm biệt"])
    out, spec = await run(store, ref, subs, dub, round=3)
    assert out.spec_key == work_key("7001", 3, "edit-spec.json")
    assert spec.script_version == ref.version == out.script_version
    assert spec.audio_sha256 == AUDIO_SHA == out.audio_sha256
    assert spec.audio_key == dub.audio_key
    assert (spec.width, spec.height, spec.fps, spec.duration_ms) == (1080, 1920, 30, VIDEO_MS)
    assert spec.font == "BeVietnamPro-SemiBold.ttf"


async def test_the_returned_hash_is_the_hash_of_the_stored_spec(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    out, spec = await run(store, ref, subs, dub)
    assert out.spec_sha256 == spec_sha256(spec)


async def test_the_drawn_cover_is_the_box_the_captions_are_laid_out_in(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    _, spec = await run(store, ref, subs, dub)
    assert spec.cover is not None
    assert spec.cover.only_with_captions is True
    assert (spec.cover.color, spec.cover.opacity_pct) == ("#101010", 92)
    # The detected region plus the cover margin in the default band, tall enough for two lines.
    expected = caption_box_for(
        place_cover_region(1080, 1920, grow_cover(subs.region, 1080, 1920), CoverGeometry()),
        1920,
    )
    assert spec.caption_box == expected
    assert spec.cover.region == spec.caption_box
    assert spec.caption_box.h >= MIN_BOX_HEIGHT


def in_collection(**settings) -> LocalizationInput:
    snapshot = CollectionSnapshot(id="0b6f3c1e-2d4a-4f8e-9a51-7c2e8d9f0a13", name="x", **settings)
    return SPEC.model_copy(update={"collection": snapshot})


@pytest.mark.parametrize(
    ("spec", "colour"),
    [
        (SPEC, "#ffff00"),  # an input from before collections
        (in_collection(), "#ffff00"),  # a collection that sets no colour
        (in_collection(caption_color="#00ff88"), "#00ff88"),
    ],
)
async def test_every_caption_is_written_with_the_collection_colour_else_yellow(
    store: ObjectStore, spec, colour: str
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào", "Một câu dài hơn để phải chia làm hai dòng"])
    _, laid_out = await run(store, ref, subs, dub, spec=spec)
    assert laid_out.captions
    assert {c.caption_color for c in laid_out.captions} == {colour}


@pytest.mark.parametrize(
    ("settings", "cover"),
    [
        ({}, ("#101010", 92)),  # the worker's configured cover
        ({"cover_color": "#2a2a2a", "cover_opacity_pct": 60}, ("#2a2a2a", 60)),
        ({"cover_color": "#2a2a2a"}, ("#2a2a2a", 92)),  # each unset part keeps its default
        ({"cover_opacity_pct": 0}, ("#101010", 0)),
    ],
)
async def test_the_cover_is_the_collection_cover_with_the_worker_defaults_for_the_rest(
    store: ObjectStore, settings, cover
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    _, laid_out = await run(store, ref, subs, dub, spec=in_collection(**settings))
    assert laid_out.cover is not None
    assert (laid_out.cover.color, laid_out.cover.opacity_pct) == cover


async def test_the_cover_and_the_captions_go_where_the_collection_puts_the_box(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    settings = {"cover_offset_pct": -10, "cover_width_pct": 100, "cover_height_pct": 10}
    _, laid_out = await run(store, ref, subs, dub, spec=in_collection(**settings))
    grown = grow_cover(subs.region, 1080, 1920)
    # 10% of 1920 tall (192 px), centred 192 px above the grown box's centre, full width.
    assert (grown.y, grown.h) == (1495, 110)
    requested = BBox(x=0, y=1495 + 55 - 192 - 96, w=1080, h=192)
    assert laid_out.caption_box == caption_box_for(requested, 1920)
    assert laid_out.caption_box.h >= layout_module.min_box_height(layout_module.caption_px(1920))
    assert laid_out.cover is not None and laid_out.cover.region == laid_out.caption_box


async def test_a_collection_box_lower_than_two_lines_still_holds_them(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    _, laid_out = await run(store, ref, subs, dub, spec=in_collection(cover_height_pct=3))
    least = layout_module.min_box_height(layout_module.caption_px(1920))
    assert least > round(1920 * 0.03) and laid_out.caption_box.h == least
    assert laid_out.cover is not None and laid_out.cover.region == laid_out.caption_box


async def test_without_a_burned_in_subtitle_the_safe_zone_follows_the_collection_box(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=None)
    _, spec = await run(store, ref, subs, dub, spec=in_collection(cover_offset_pct=-50))
    zone = safe_zone(1080, 1920)
    assert spec.cover is None
    # Half the frame (960 px) higher.
    assert spec.caption_box == zone.model_copy(update={"y": zone.y - 960})


async def test_without_a_burned_in_subtitle_there_is_no_cover(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=None)
    _, spec = await run(store, ref, subs, dub)
    assert spec.cover is None
    zone = safe_zone(1080, 1920)
    assert spec.caption_box == place_cover_region(1080, 1920, zone, CoverGeometry())


async def test_a_video_with_nothing_to_caption_gets_no_cover(store: ObjectStore) -> None:
    """Nothing is drawn in place of the burned-in text, so hiding it would only take
    picture away: the box would sit over whatever is behind that text."""
    ref, subs, dub = await stage(store, [], region=BURNED_IN)
    _, spec = await run(store, ref, subs, dub)
    assert spec.captions == ()
    assert spec.cover is None


async def test_every_line_of_every_caption_fits_the_box_at_its_own_size(
    store: ObjectStore,
) -> None:
    texts = [
        "Xin chào",
        "Hôm nay chúng ta sẽ cùng nhau học cách nấu một nồi phở bò thật ngon tại nhà",
        "Chúng ta cùng đi qua cánh đồng lúa chín vàng dưới nắng chiều " * 3,
    ]
    ref, subs, dub = await stage(store, texts)
    _, spec = await run(store, ref, subs, dub)
    max_width = spec.caption_box.w * (1 - 2 * BOX_PADDING)
    assert len(spec.captions) > len(texts)  # the long one was split
    for caption in spec.captions:
        lines = caption.text.split("\n")
        assert len(lines) <= 2
        assert lines_fit(lines, caption.font_px, max_width)


async def test_captions_say_what_the_voice_was_made_from_even_when_a_cue_was_split(
    store: ObjectStore,
) -> None:
    texts = ["Xin chào", "Chúng ta cùng đi qua cánh đồng lúa chín vàng dưới nắng chiều " * 3]
    ref, subs, dub = await stage(store, texts)
    _, spec = await run(store, ref, subs, dub)
    doc = DubSegmentsDocument.model_validate_json(
        store.get_bytes(dub.segments_key, produced_by="test")
    )
    for seg in doc.segments:
        shown = " ".join(c.text.replace("\n", " ") for c in spec.captions if c.segment_id == seg.id)
        meta = store.metadata(seg.tts_key)
        assert meta is not None
        assert shown == base64.b64decode(meta[META_TEXT]).decode().strip()


async def test_a_caption_is_shown_while_its_line_is_spoken_and_never_into_the_next(
    store: ObjectStore,
) -> None:
    # Segment 0 starts at 0 and its slot ends at 2000; the clip is 5 s long, so the
    # line is still being spoken when segment 1 starts at 3000.
    ref, subs, dub = await stage(store, ["x" * 100, "Tạm biệt"], seconds_per_char=0.05)
    _, spec = await run(store, ref, subs, dub)
    first = [c for c in spec.captions if c.segment_id == 0]
    second = [c for c in spec.captions if c.segment_id == 1]
    assert (first[0].start_ms, first[-1].end_ms) == (0, 3000)
    assert second[0].start_ms == 3000


async def test_pieces_of_a_split_cue_tile_its_interval_without_gap_or_overlap(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(
        store, ["Chúng ta cùng đi qua cánh đồng lúa chín vàng dưới nắng chiều " * 3]
    )
    _, spec = await run(store, ref, subs, dub)
    cues = list(spec.captions)
    assert len(cues) > 1
    assert cues[0].start_ms == 0
    for before, after in zip(cues, cues[1:], strict=False):
        assert before.end_ms == after.start_ms


async def test_a_caption_never_outlasts_the_video(store: ObjectStore) -> None:
    ref, subs, dub = await stage(
        store,
        ["x" * 20] * 7,
        slot_ms=5000,
        seconds_per_char=0.5,  # segment 6 starts at 18 s
    )
    _, spec = await run(store, ref, subs, dub)
    assert max(c.end_ms for c in spec.captions) == VIDEO_MS


async def test_a_segment_that_starts_after_the_video_ends_has_no_caption(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["một"] * 8)  # segment 7 starts at 21 s
    _, spec = await run(store, ref, subs, dub)
    assert {c.segment_id for c in spec.captions} == set(range(7))


async def test_the_source_video_is_copied_into_work_for_the_renderer(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    _, spec = await run(store, ref, subs, dub)
    assert spec.source_key == work_key("7001", 0, "source.mp4")
    assert store.get_bytes(spec.source_key, produced_by="test") == b"video-bytes"


async def test_laying_out_twice_gives_the_same_spec_and_the_same_hash(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào", "Tạm biệt"])
    first, _ = await run(store, ref, subs, dub)
    second, _ = await run(store, ref, subs, dub)
    assert first == second


async def test_a_track_made_from_another_script_version_is_refused_for_good(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], script_version=2)
    newer = LocalizedScriptRef(script_key=script_key("7001", 3), version=3)
    put_script(store, [segment(0, "Xin chào")], version=3)  # same words, newer version
    with pytest.raises(ApplicationError) as info:
        await run(store, newer, subs, dub)
    assert info.value.type == "ScriptDubMismatch"
    assert info.value.non_retryable is True


async def test_a_line_spoken_differently_from_how_it_is_written_is_refused_for_good(
    store: ObjectStore,
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào", "Tạm biệt"], spoken={1: "Hẹn gặp lại"})
    with pytest.raises(ApplicationError) as info:
        await run(store, ref, subs, dub)
    assert info.value.type == "ScriptDubMismatch"
    assert info.value.non_retryable is True


async def test_nothing_is_stored_when_the_layout_is_refused(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], spoken={0: "khác"})
    with pytest.raises(ApplicationError):
        await run(store, ref, subs, dub)
    assert not store.exists(work_key("7001", 1, "edit-spec.json"))


# --- limits on what a file somebody else made can ask of the renderer -------------------


@pytest.mark.parametrize(
    ("over", "what"),
    [
        ({"width": 8192}, "8192x1920"),
        ({"height": 4097}, "4097"),
        ({"width": 3840, "height": 2160}, "3840x2160 is over 2088960 pixels"),
        ({"width": 4096, "height": 4096}, "4096x4096 is over 2088960 pixels"),
        ({"fps": 240}, "240 fps"),
        ({"duration_ms": 0}, "no length"),
    ],
)
async def test_a_video_too_large_for_the_renderer_is_refused_for_good(
    store: ObjectStore, over: dict, what: str
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    big = ingest().model_copy(update=over)
    with pytest.raises(ApplicationError, match=what) as info:
        await run(store, ref, subs, dub, prep=big)
    assert (info.value.type, info.value.non_retryable) == ("VideoOutOfBounds", True)
    assert not store.exists(work_key("7001", 1, "edit-spec.json"))


async def test_a_video_at_the_limits_is_accepted(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=None)
    edge = ingest(width=1920, height=1088).model_copy(update={"fps": 120})
    _, spec = await run(store, ref, subs, dub, prep=edge)
    assert (spec.width, spec.height, spec.fps) == (1920, 1088, 120)


async def test_a_long_video_is_accepted_whatever_its_length(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=None)
    long = ingest().model_copy(update={"duration_ms": 20 * 60 * 1000 + 9_000})
    _, spec = await run(store, ref, subs, dub, prep=long)
    assert spec.duration_ms == 20 * 60 * 1000 + 9_000


async def test_a_portrait_video_at_the_area_limit_is_accepted(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=None)
    _, spec = await run(store, ref, subs, dub, prep=ingest(width=1088, height=1920))
    assert (spec.width, spec.height) == (1088, 1920)


async def test_too_many_captions_are_refused_for_good(
    store: ObjectStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    one = Caption(segment_id=0, start_ms=0, end_ms=1, text="a", font_px=48)
    monkeypatch.setattr(layout_module, "build_captions", lambda *a, **k: (one,) * 2001)
    with pytest.raises(ApplicationError) as info:
        await run(store, ref, subs, dub)
    assert (info.value.type, info.value.non_retryable) == ("InvalidEditSpec", True)


def test_the_spec_model_enforces_the_same_limits() -> None:
    base = EditSpec.model_validate(
        {
            "source_key": "work/7001/r0/source.mp4",
            "audio_key": "work/7001/r1/dubbed.wav",
            "audio_sha256": AUDIO_SHA,
            "script_version": 1,
            "width": 1080,
            "height": 1920,
            "fps": 30,
            "duration_ms": 1000,
            "cover": None,
            "caption_box": {"x": 0, "y": 0, "w": 10, "h": 10},
            "captions": [],
            "font": "f.ttf",
            "font_sha256": "d" * 64,
        }
    )
    for field, value in (("width", 4097), ("fps", 121), ("duration_ms", 0)):
        with pytest.raises(ValidationError):
            EditSpec.model_validate({**base.model_dump(), field: value})
    # Each side is within its own limit, the pixels together are not.
    with pytest.raises(ValidationError, match="pixels"):
        EditSpec.model_validate({**base.model_dump(), "width": 3840, "height": 2160})
    EditSpec.model_validate({**base.model_dump(), "width": 1920, "height": 1088})


# --- the font is identified by its bytes --------------------------------------------------


async def test_the_spec_names_the_font_by_the_hash_of_its_bytes(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    _, spec = await run(store, ref, subs, dub)
    assert spec.font_sha256 == hashlib.sha256(Path(FONT).read_bytes()).hexdigest()


def test_a_font_with_other_bytes_has_another_identity(tmp_path: Path) -> None:
    other = tmp_path / "BeVietnamPro-SemiBold.ttf"
    other.write_bytes(Path(FONT).read_bytes() + b"\0")
    assert FontMeter(str(other)).sha256 != FontMeter(FONT).sha256


# --- characters the font lacks ----------------------------------------------------------------


@pytest.mark.parametrize("text", ["你好 Xin chào", "Xin chào \U0001f600", "Tên: 王"])
async def test_a_character_the_font_lacks_is_refused_for_good_naming_the_segment(
    store: ObjectStore, text: str
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào", text])
    with pytest.raises(ApplicationError) as info:
        await run(store, ref, subs, dub)
    assert (info.value.type, info.value.non_retryable) == ("UncoveredGlyphs", True)
    assert "segment 1" in str(info.value) and "segment 0" not in str(info.value)
    assert not store.exists(work_key("7001", 1, "edit-spec.json"))


def test_vietnamese_in_either_unicode_form_is_covered() -> None:
    text = "Tiếng Việt: ắ ầ ẫ ự ộ ở Đ đ"
    assert meter.missing_chars(text) == []
    assert meter.missing_chars(unicodedata.normalize("NFD", text)) == []
    assert meter.missing_chars("Xin\u00a0chào,\n“thế”… 100%") == []


def test_the_missing_characters_are_listed() -> None:
    assert meter.missing_chars("a你b你\U0001f600") == sorted({"你", "\U0001f600"})


# --- the cover is a subtitle, not a stray detection -------------------------------------------


@pytest.mark.parametrize(
    "region",
    [
        BBox(x=0, y=500, w=1080, h=800),  # a third of the way up and 800 px tall
        BBox(x=0, y=0, w=1080, h=1000),  # more than half the frame
    ],
)
async def test_a_detected_region_too_large_to_be_a_subtitle_is_refused(
    store: ObjectStore, region: BBox
) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=region)
    with pytest.raises(ApplicationError, match="detect_subtitles") as info:
        await run(store, ref, subs, dub)
    assert (info.value.type, info.value.non_retryable) == ("ImplausibleCover", True)


async def test_a_tall_but_plausible_subtitle_band_is_accepted(store: ObjectStore) -> None:
    # 30% of the frame's height is a large subtitle, and still a subtitle.
    ref, subs, dub = await stage(
        store, ["Xin chào"], region=BBox(x=100, y=1200, w=880, h=int(1920 * 0.30))
    )
    _, spec = await run(store, ref, subs, dub)
    assert spec.cover is not None


async def test_a_thin_cover_still_gets_a_caption_box_of_two_lines(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"], region=BBox(x=100, y=1800, w=880, h=40))
    _, spec = await run(store, ref, subs, dub)
    assert spec.caption_box.h >= MIN_BOX_HEIGHT
    assert spec.caption_box.y + spec.caption_box.h <= 1920
    # The black box grows to the caption box, so two lines cannot spill out of it.
    assert spec.cover is not None and spec.cover.region == spec.caption_box


# --- the source copy and the startup check ---------------------------------------------------


async def test_a_source_downloaded_again_is_copied_again(store: ObjectStore) -> None:
    ref, subs, dub = await stage(store, ["Xin chào"])
    await run(store, ref, subs, dub)
    store.put_bytes("source/7001.mp4", b"a different video")
    _, spec = await run(store, ref, subs, dub)
    assert store.get_bytes(spec.source_key, produced_by="test") == b"a different video"


def test_the_layout_stage_refuses_to_start_without_raqm(
    store: ObjectStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(layout_module.features, "check", lambda name: False)
    with pytest.raises(RuntimeError, match="raqm"):
        layout(store)


def test_explicit_unresolved_keeps_identity_but_has_no_caption_or_srt():
    from localization.activities.layout_captions import caption_spans
    from localization.contracts import LocalizedScript

    omitted = segment(1, "", start_ms=3000).model_copy(
        update={"status": "unresolved", "reason": "No source evidence"}
    )
    script = LocalizedScript(
        aweme_id="7001",
        version=1,
        prompt_version="test",
        segments=(
            segment(0, "xin chào", start_ms=0),
            omitted,
        ),
    )
    doc = DubSegmentsDocument(
        aweme_id="7001",
        script_version=1,
        segments=(
            DubSegment(
                id=1,
                text_vi="",
                status="unresolved",
                reason=omitted.reason,
                duration_ms=0,
                stretch_ratio=1.0,
                overflow_unresolved=False,
            ),
        ),
    )
    spans = caption_spans(script, doc, VIDEO_MS)
    assert [s[0] for s in spans] == [0]
    assert script.segments[1].id == 1 and script.segments[1].reason


@pytest.mark.parametrize(
    ("frame_h", "px", "gap", "stroke"),
    [(576, 22, 31, 4), (1080, 42, 59, 8), (720, 28, 39, 6), (1920, 75, 105, 15)],
)
def test_dubbed_caption_style_scales_from_42px_at_1080(frame_h, px, gap, stroke):
    assert layout_module.caption_px(frame_h) == px
    assert layout_module.line_gap_px(px) == gap
    assert layout_module.stroke_px(px) == stroke


def test_a_taller_frame_gets_larger_captions_and_a_taller_minimum_box():
    small, large = layout_module.caption_px(576), layout_module.caption_px(1080)
    assert large > small
    fitted = fit("Xin chào các bạn", meter, MAX_W, large)
    assert fitted is not None and fitted.size == large
    thin = BBox(x=0, y=900, w=800, h=10)
    assert layout_module.caption_box_for(thin, 1080).h == layout_module.min_box_height(large)
    assert layout_module.caption_box_for(thin, 576).h == layout_module.min_box_height(small)


@pytest.mark.parametrize("frame_h", [576, 720, 1080, 1920])
def test_subtitles_only_uses_the_selected_font_size_and_fits_two_lines(frame_h):
    assert layout_module.caption_px(frame_h, "subtitles_only") == 45
    thin = BBox(x=0, y=frame_h - 100, w=800, h=10)
    box = layout_module.caption_box_for(thin, frame_h, "subtitles_only")
    assert box.h == layout_module.min_box_height(45)
    assert 0 <= box.y and box.y + box.h <= frame_h
