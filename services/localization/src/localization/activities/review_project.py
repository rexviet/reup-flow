"""Commit a closed, immutable review revision and resolve it only through durable HEAD."""

import asyncio
import hashlib
import html
import json
import tempfile
import uuid
from collections.abc import Sequence
from pathlib import Path

from temporalio import activity

from localization.activities.cover_geometry import CoverGeometry, place_cover
from localization.activities.layout_captions import (
    Fitted,
    FontMeter,
    caption_px,
    caption_spans,
    check_one_translation,
    fit_at_size,
    line_gap_px,
    stroke_px,
)
from localization.activities.script_document import read_script
from localization.activities.srt_document import srt_document
from localization.contracts import (
    DEFAULT_CAPTION_COLOR,
    CollectionSnapshot,
    DubbedAudio,
    DubSegmentsDocument,
    IngestResult,
    LocalizationInput,
    LocalizedScriptRef,
    ProjectRef,
    ReviewAsset,
    ReviewCue,
    ReviewHead,
    ReviewProjectManifest,
    ReviewSubCue,
    SourceSnapshot,
    SubProjectRef,
    SubtitleDocument,
    SubtitleTrack,
    SubTrack,
    Watermark,
)
from localization.contracts.source_subtitles import SourceSubtitleTrack, SubtitleScript
from localization.contracts.voice import REVIEW_PROVIDERS
from localization.storage.object_store import (
    ArtifactMissingError,
    ObjectStore,
    StorageConflictError,
    project_head_key,
    require_work_key,
)

# Exact preview/export/audit script bytes for the hyperframes@0.8.77 pin,
# verified in spikes/hyperframes-review/runtime-hashes.json. Pin changes require revalidation.
STUDIO_SCRIPT_HASHES = (
    'sha256-1NaPMYUKTBJf+EQgmLuxFb4NpExL2fwEdu4pe1DrbGA=',
    'sha256-jWP5kfKnx6ah1IBs1eA0aMsgqiW+80c8qS3ElzlxnZs=',
    'sha256-CZ/tma7JM9fri7GfVcXTRStvyaNY9SQN0ALiUzFUCSg=',
    'sha256-PZN9mqWvTzonpe3Dnxgp5KAwQt1+SgaUor5MEXQvTIg=',
    'sha256-AOXLZmVllgeJaLs7s+DAgn/WRA0VmjpvZwew+1yDrNk=',
    "sha256-zcLdksF+4QBI6fkxZlhQ1MYhJBdseOJQ0RvIBMFDeh4=",
    "sha256-Ev6N67HGBwff9zraXAs7JeL3vnlbes4/itGiifbJZcg=",
    "sha256-xKHOrX/qi+sdXQhEmwncwWmJE9QoFBcSNaP6wHm/pWQ=",
    "sha256-wtEn1rpV5DbEVJ/gCdI8hx5LwJqDV8xii8bCgjbnHO8=",
    "sha256-m/Ec/hWgpgEFw7vdX1OqVjN4hYw91Db05P5gkOtgNdw=",
)


# How strongly a source watermark is blurred in the review project and its render.
WATERMARK_BLUR_PX = 14


def _watermark_style(watermarks: Sequence[Watermark]) -> str:
    """The blur over a source watermark; a project without any keeps the markup it had."""
    if not watermarks:
        return ""
    blur = f"blur({WATERMARK_BLUR_PX}px)"
    return (
        ".watermark-mask{position:absolute;box-sizing:border-box;background:rgba(0,0,0,.01);"
        f"backdrop-filter:{blur};-webkit-backdrop-filter:{blur}}}\n"
    )


def checksum(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _mask_style(cover_color: str | None, cover_opacity_pct: int | None) -> str:
    """The source mask: a solid box in the collection's cover colour at its opacity, or,
    for a project without one, the white blur every project had before."""
    if cover_color is None or cover_opacity_pct is None:
        return "background:rgba(255,255,255,.25);backdrop-filter:blur(12px)"
    red, green, blue = bytes.fromhex(cover_color[1:])
    return f"background:rgba({red},{green},{blue},{cover_opacity_pct / 100:g})"


# Why a subtitle line the translator or a relayout could not fit in two lines is flagged.
OVERFLOW_REASON = "caption longer than 2 lines; shorten it"


def _caption_widths(ingest_width: int, geometry: CoverGeometry) -> tuple[float, float]:
    """The width a caption box starts at and the widest it may grow to: a long caption widens
    its own box up to 90% of the frame, or to the collection's width when that is wider."""
    if geometry.width_pct is None:
        return ingest_width * 0.6, ingest_width * 0.9
    return (
        ingest_width * geometry.width_pct / 100,
        ingest_width * max(90, geometry.width_pct) / 100,
    )


def _fit_caption(text, meter, px, base_width, max_width, *, lenient=False):
    """`text` wrapped in the narrowest box (base width up to the maximum) that holds it in two
    lines, or in the widest one when none does: the fit and the box width. A word wider than
    the frame cannot be wrapped: that raises, unless `lenient`, which draws the text on one
    line in the widest box (a subtitle line is flagged for a person, not refused)."""
    longest = max(meter.width(word, px) for word in text.split())
    width = max(base_width, min(max_width, longest + 16))
    while True:
        try:
            fit = fit_at_size(text, meter, width - 16, px)
        except ValueError:
            if not lenient:
                raise
            return Fitted((" ".join(text.split()),), px), max_width
        if len(fit.lines) <= 2 or width >= max_width:
            return fit, width
        width = min(max_width, width + 16)


def _fits_two_lines(text, meter, px, max_width) -> bool:
    try:
        return len(fit_at_size(text, meter, max_width - 16, px).lines) <= 2
    except ValueError:  # a word wider than the frame
        return False


def flag_overflowing_sub_cues(sub_cues, ingest, font_path, geometry: CoverGeometry | None = None):
    """The subtitle cues, each translated line that no longer fits in two lines in the widest
    caption box flagged `inferred` with the reason. The text is never cut: a reviewer shortens
    it, and the publish gate holds the project until then."""
    geometry = geometry or CoverGeometry()
    meter = FontMeter(str(font_path))
    px = geometry.font_px(ingest.height, caption_px(ingest.height))
    _, max_width = _caption_widths(ingest.width, geometry)
    flagged = []
    for cue in sub_cues:
        if cue.status == "translated" and cue.text_vi.strip() and not _fits_two_lines(
            cue.text_vi, meter, px, max_width
        ):
            cue = cue.model_copy(update={"status": "inferred", "reason": OVERFLOW_REASON})
        flagged.append(cue)
    return tuple(flagged)


def sub_flags(sub_cues) -> tuple[str, ...]:
    """What in the subtitle needs a person, one reason per kind of line, naming its ids:
    the publish gate holds exactly these lines back."""
    flags = []
    for status, said in (
        ("unresolved", "removed or unreadable (not shown)"),
        ("inferred", "inferred or too long, shown as is"),
    ):
        ids = [c.id for c in sub_cues if c.status == status]
        if ids:
            flags.append(f"subtitle lines {ids[:20]} {said}")
    return tuple(flags)


def project_html(
    cues,
    video,
    mixed,
    font,
    subtitles,
    ingest,
    *,
    font_path,
    caption_color: str | None = None,
    cover_color: str | None = None,
    cover_opacity_pct: int | None = None,
    geometry: CoverGeometry | None = None,
    watermarks: Sequence[Watermark] = (),
    caption_mode: str = "voice",
    sub_cues=(),
) -> bytes:
    """Escaped text and fixed markup; no caption/reason becomes executable script. The
    colours are the collection's, validated as `HexColor` by the manifest; a project
    without them is drawn as before (yellow text, white blur). `geometry` is where the
    collection puts the cover box; without it the box is the one found from the source.
    `watermarks` are blurred in place while each shows. In `voice` mode the captions are the
    voice `cues` (`cue-N`); in `source_sub` mode they are `sub_cues` (`sub-N`) and no voice
    cue is drawn. The source mask is the same in both: it covers the whole video."""
    duration = ingest.duration_ms / 1000
    video_name, mix_name, font_name = (Path(a.key).name for a in (video, mixed, font))
    # The caption and source mask share one vertical box. Measure the actual bundled
    # font, including padding/outline, instead of letting the browser wrap beyond it.
    top = subtitles.region.y if subtitles.region is not None else round(ingest.height * 0.8)
    height = subtitles.region.h if subtitles.region is not None else round(ingest.height * 0.14)
    geometry = geometry or CoverGeometry()
    cover = place_cover(ingest.height, top, height, 60, geometry)
    top, height = cover.top, cover.height
    base_width, max_width = _caption_widths(ingest.width, geometry)
    meter = FontMeter(str(font_path))
    px = geometry.font_px(ingest.height, caption_px(ingest.height))
    gap, stroke = line_gap_px(px), stroke_px(px)
    bottom = min(ingest.height, top + height)

    def box_style(width, box_height):
        percent = width / ingest.width * 100
        return (
            f"left:{(100 - percent) / 2:g}%;width:{percent:g}%;"
            f"top:{max(0, bottom - box_height)}px;height:{box_height}px"
        )

    default_box = box_style(base_width, height)
    fitted, boxes = {}, {}
    prefix, shown = ("sub", sub_cues) if caption_mode == "source_sub" else ("cue", cues)
    visible = sorted((c for c in shown if c.text_vi.strip()), key=lambda c: c.start_ms)
    for c in visible:
        fit, width = _fit_caption(
            c.text_vi, meter, px, base_width, max_width, lenient=caption_mode == "source_sub"
        )
        box_height = max(height, len(fit.lines) * gap + 8)
        if box_height > ingest.height:
            raise ValueError(f"caption box exceeds the frame at {px}px")
        fitted[c.id], boxes[c.id] = fit, box_style(width, box_height)
    cue_boxes = "".join(f"#{prefix}-{identity}{{{box}}}" for identity, box in boxes.items())
    text_color = caption_color or DEFAULT_CAPTION_COLOR
    left_width = f"left:{(100 - cover.width_pct) / 2:g}%;width:{cover.width_pct:g}%;"
    style = f"""
@font-face{{font-family:Review;src:url('{font_name}')}}
body{{margin:0;background:#181818}}#review{{position:relative;overflow:hidden;
width:{ingest.width}px;height:{ingest.height}px}}video{{width:100%;height:100%}}
.caption,.source-mask{{position:absolute;{left_width}
box-sizing:border-box}}
.caption{{top:{top}px;height:{height}px;padding:4px 8px;
display:flex;align-items:center;justify-content:center;font:{px}px/{gap}px Review,sans-serif;
color:{text_color};text-align:center;white-space:pre;-webkit-text-stroke:{stroke}px #000;
paint-order:stroke fill}}
.source-mask{{{_mask_style(cover_color, cover_opacity_pct)}}}
{_watermark_style(watermarks)}{cue_boxes}
"""
    # Contiguous spans keep the box visible through gaps. Only a long caption's
    # own span expands; a long line elsewhere must not widen every other caption.
    spans, cursor = [], 0
    for c in visible:
        if c.start_ms > cursor:
            spans.append((cursor, c.start_ms, default_box))
        if c.end_ms > c.start_ms:
            spans.append((c.start_ms, c.end_ms, boxes[c.id]))
        cursor = c.end_ms
    if cursor < ingest.duration_ms:
        spans.append((cursor, ingest.duration_ms, default_box))
    merged = []
    for start, end, box in spans:
        if merged and merged[-1][1] == start and merged[-1][2] == box:
            merged[-1] = (merged[-1][0], end, box)
        else:
            merged.append((start, end, box))
    masks = [
        f'<div data-hf-id="hf-mask-{i}" id="mask-{i}" class="clip source-mask" '
        f'data-start="{start / 1000}" data-duration="{(end - start) / 1000}" data-track-index="1" '
        f'style="{box}"></div>'
        for i, (start, end, box) in enumerate(merged)
    ]
    # One track each: a watermark on the left and one on the right can show at once.
    blurs = [
        f'<div data-hf-id="hf-wm-{i}" id="wm-{i}" class="clip watermark-mask" '
        f'data-start="{w.start_ms / 1000}" data-duration="{(w.end_ms - w.start_ms) / 1000}" '
        f'data-track-index="{4 + i}" style="left:{w.region.x}px;top:{w.region.y}px;'
        f'width:{w.region.w}px;height:{w.region.h}px"></div>'
        for i, w in enumerate(watermarks)
    ]
    captions = [
        f'<div data-hf-id="hf-{prefix}-{c.id}" id="{prefix}-{c.id}" class="clip caption" '
        f'data-start="{c.start_ms / 1000}" '
        f'data-duration="{(c.end_ms - c.start_ms) / 1000}" data-track-index="2">'
        f"{html.escape(chr(10).join(fitted[c.id].lines))}</div>"
        for c in shown
        if c.text_vi.strip()
    ]
    # HyperFrames owns media timing in preview and deterministic frame capture.
    studio_scripts = " ".join(f"'{digest}'" for digest in STUDIO_SCRIPT_HASHES)
    listing = [c.model_dump(mode="json") for c in cues]
    if caption_mode == "source_sub":
        listing = {"cues": listing, "sub_cues": [c.model_dump(mode="json") for c in sub_cues]}
    data = json.dumps(listing, ensure_ascii=False)
    data = data.replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")
    return f'''<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self';
script-src {studio_scripts}
http://127.0.0.1:3002/api/runtime.js; style-src 'unsafe-inline';
font-src 'self' data:; img-src 'self' data:; media-src 'self';
object-src 'none'; base-uri 'none'">
<title>Review project</title><style>{style}</style></head><body>
<main data-hf-id="hf-review" id="review" data-composition-id="review" data-start="0"
data-duration="{duration}" data-width="{ingest.width}" data-height="{ingest.height}"
data-no-timeline>
<video data-hf-id="hf-source" id="source" src="{video_name}"
data-start="0" data-duration="{duration}"
data-track-index="0" muted playsinline></video>
<audio data-hf-id="hf-mix" id="mix" src="{mix_name}" data-start="0" data-duration="{duration}"
data-track-index="3"></audio>
{"".join(blurs)}{"".join(masks)}{"".join(captions)}</main>
<script type="application/json" id="cue-data">{data}</script>
</body></html>'''.encode()


class ReviewProjectActivity:
    def __init__(
        self,
        store: ObjectStore,
        *,
        font_path: str,
        model: str,
        cover_color: str,
        cover_opacity: float,
    ) -> None:
        """`cover_color` and `cover_opacity` are the worker's configured cover: they
        complete a collection that sets only one part of its cover."""
        self._store = store
        self._font_path = font_path
        self._model = model
        self._cover_color = cover_color
        self._cover_opacity_pct = round(cover_opacity * 100)

    def _settings(self, collection: CollectionSnapshot | None) -> dict:
        """The collection's settings as the manifest keeps them. The cover is resolved
        here, so every later revision draws the same one without the worker's config."""
        if collection is None:
            return {}
        cover = {}
        if collection.cover_color is not None or collection.cover_opacity_pct is not None:
            opacity = collection.cover_opacity_pct
            cover = {
                "cover_color": collection.cover_color or self._cover_color,
                "cover_opacity_pct": self._cover_opacity_pct if opacity is None else opacity,
            }
        # Only the geometry the collection sets: a manifest without it keeps the automatic box.
        geometry = {
            name: value
            for name in (
                "cover_offset_pct",
                "cover_width_pct",
                "cover_height_pct",
                "caption_size_pct",
            )
            if (value := getattr(collection, name)) is not None
        }
        return {
            "caption_color": collection.caption_color,
            "bgm_volume_pct": collection.bgm_volume_pct,
            "original_voice_pct": collection.original_voice_pct,
            # Only a run started before the volume percentage carries an offset.
            "bgm_offset_db": collection.bgm_offset_db,
            **cover,
            **geometry,
        }

    @activity.defn(name="capture_review_source")
    async def capture_review_source(self, spec: LocalizationInput) -> SourceSnapshot:
        key = f"work/{spec.aweme_id}/g{spec.generation}/r0/source.mp4"
        return await asyncio.to_thread(self._store.capture_source, spec.video_key, key)

    @activity.defn(name="build_review_project")
    async def build_review_project(
        self,
        spec: LocalizationInput,
        dub: DubbedAudio,
        ingest: IngestResult,
        subtitles: SubtitleTrack,
        engine: str | None,
    ) -> ProjectRef:
        return await asyncio.to_thread(self._build, spec, dub, ingest, subtitles, engine)

    @activity.defn(name="build_review_project_v2")
    async def build_review_project_v2(
        self,
        spec: LocalizationInput,
        dub: DubbedAudio,
        ingest: IngestResult,
        subtitles: SubtitleTrack,
        engine: str | None,
        sub_track: SubTrack,
    ) -> SubProjectRef:
        """The project of a run that reads its subtitle as a track of its own. `sub_track` holds
        the references of the source lines and their translation, or neither when the video
        shows no subtitle.

        The project's captions are the subtitle cues, a track of its own; the voice cues keep
        only what is spoken. A video with no subtitle gets no captions, and the source mask
        still covers the band as it always has."""
        for ref in (sub_track.source, sub_track.script):
            if ref is not None:
                require_work_key(spec, ref.key)
        ref = await asyncio.to_thread(
            self._build, spec, dub, ingest, subtitles, engine, sub_track
        )
        _, manifest, _ = await asyncio.to_thread(resolve_project, self._store, ref.project_key)
        return SubProjectRef(project_key=ref.project_key, sub_flags=sub_flags(manifest.sub_cues))

    def _sub_cues(self, sub_track: SubTrack, subtitles: SubtitleTrack) -> tuple[ReviewSubCue, ...]:
        """One cue per source line, with its translation. The track must be the one read from
        the band this project is built on, and the translation must answer every line."""
        if sub_track.source is None or sub_track.script is None:
            return ()
        track = SourceSubtitleTrack.model_validate_json(
            self._store.get_bytes(sub_track.source.key, produced_by="read_source_subtitles")
        )
        if track.subtitle_key != subtitles.subtitle_key:
            raise ValueError("the source subtitles were read from another subtitle band")
        if len(track.lines) != sub_track.source.line_count:
            raise ValueError("the source subtitles differ from their reference")
        script = SubtitleScript.model_validate_json(
            self._store.get_bytes(sub_track.script.key, produced_by="translate_subtitles")
        )
        translated = {line.id: line for line in script.lines}
        if set(translated) != {line.id for line in track.lines}:
            raise ValueError("the subtitle translation does not answer the source lines")
        return tuple(
            ReviewSubCue(
                id=line.id,
                start_ms=line.start_ms,
                end_ms=line.end_ms,
                text_zh=line.text_zh,
                text_vi=translated[line.id].text_vi,
                status=translated[line.id].status,
                reason=translated[line.id].reason,
            )
            for line in track.lines
        )

    def _build(self, spec, dub, ingest, subtitles, engine, sub_track=None) -> ProjectRef:
        """`sub_track` is None for a voice project (captions are the voice cues), else the
        subtitle track whose cues become the captions."""
        source_snapshot = spec.source_snapshot
        if source_snapshot is None or spec.voice.provider not in REVIEW_PROVIDERS:
            raise ValueError("review projects require a captured VoiceStudio run")
        head_key = project_head_key(spec.aweme_id, spec.generation)
        try:
            resolve_project(self._store, head_key)
        except ArtifactMissingError as exc:
            if exc.key != head_key:
                raise
        else:
            return ProjectRef(project_key=head_key)
        for key in (
            dub.script_key,
            dub.segments_key,
            dub.audio_key,
            ingest.bgm_key,
            subtitles.subtitle_key,
            source_snapshot.snapshot_key,
        ):
            require_work_key(spec, key)
        script = read_script(self._store, dub.script_key, spec)
        doc = DubSegmentsDocument.model_validate_json(
            self._store.get_bytes(dub.segments_key, produced_by="dub_script")
        )
        check_one_translation(
            script,
            LocalizedScriptRef(script_key=dub.script_key, version=dub.script_version),
            dub,
            doc,
        )
        source_subs = SubtitleDocument.model_validate_json(
            self._store.get_bytes(subtitles.subtitle_key, produced_by="detect_subtitles")
        )
        if (
            len({s.id for s in doc.segments}) != len(doc.segments)
            or doc.aweme_id != spec.aweme_id
            or {s.id for s in doc.segments} != {s.id for s in script.segments}
        ):
            raise ValueError("dub identity/segment mismatch")
        sub_cues = self._sub_cues(sub_track, subtitles) if sub_track is not None else ()
        caption_mode = "voice" if sub_track is None else "source_sub"
        prefix = f"review/{spec.aweme_id}/g{spec.generation}/assets/"
        with tempfile.TemporaryDirectory(prefix="review-project-") as tmp:
            root = Path(tmp)

            def asset_file(path, suffix):
                with path.open("rb") as src:
                    digest = hashlib.file_digest(src, "sha256").hexdigest()
                key = prefix + digest + suffix
                self._store.put_immutable_file(key, path)
                return ReviewAsset(key=key, sha256=digest)

            def asset_bytes(data, suffix):
                path = root / (checksum(data) + suffix)
                path.write_bytes(data)
                return asset_file(path, suffix)

            def copy_asset(key, suffix, producer):
                path = root / (uuid.uuid4().hex + suffix)
                self._store.download_file(key, path, produced_by=producer)
                return asset_file(path, suffix)

            video = copy_asset(source_snapshot.snapshot_key, ".mp4", "capture_review_source")
            if video.sha256 != source_snapshot.sha256:
                raise ValueError("source snapshot checksum mismatch")
            mixed = copy_asset(dub.audio_key, ".wav", "assemble_audio")
            if mixed.sha256 != dub.audio_sha256:
                raise ValueError("mixed audio checksum mismatch")
            try:
                bgm = copy_asset(ingest.bgm_key, ".wav", "ingest")
            except ArtifactMissingError:
                if any(s.status != "unresolved" for s in script.segments):
                    raise
                # The assembler already emitted BGM or silence with no spoken clips.
                bgm = mixed
            try:
                vocals = copy_asset(ingest.vocals_key, ".wav", "ingest")
            except ArtifactMissingError:
                # A revoice then mixes without the original voice, as before.
                vocals = None
            font = asset_file(Path(self._font_path), ".ttf")
            by_id = {s.id: s for s in doc.segments}
            spans = {
                i: (start, end)
                for i, start, end, _ in caption_spans(script, doc, ingest.duration_ms)
            }
            cues, copied_segments = [], []
            for seg in script.segments:
                audio = by_id[seg.id]
                if (audio.text_vi, audio.status, audio.reason) != (
                    seg.text_vi,
                    seg.status,
                    seg.reason,
                ):
                    raise ValueError("caption and active dub differ at initial commit")
                clip = (
                    copy_asset(audio.tts_key, ".wav", "synthesize")
                    if audio.tts_key is not None
                    else None
                )
                start, end = spans.get(seg.id, (seg.start_ms, seg.end_ms))
                cues.append(
                    ReviewCue(
                        id=seg.id,
                        source_segment_ids=(seg.id,),
                        start_ms=start,
                        end_ms=end,
                        text_vi=seg.text_vi,
                        status=seg.status,
                        reason=seg.reason,
                        clip=clip,
                        spoken_text=audio.text_vi,
                        audio_start_ms=seg.start_ms,
                        audio_duration_ms=audio.duration_ms,
                        stretch_ratio=audio.stretch_ratio,
                        overflow_unresolved=audio.overflow_unresolved,
                    )
                )
                copied_segments.append(
                    audio.model_copy(update={"tts_key": clip.key if clip else None})
                )
            revision = uuid.uuid4().hex
            settings = self._settings(spec.collection)
            geometry = CoverGeometry(
                offset_pct=settings.get("cover_offset_pct"),
                width_pct=settings.get("cover_width_pct"),
                height_pct=settings.get("cover_height_pct"),
                size_pct=settings.get("caption_size_pct"),
            )
            sub_cues = flag_overflowing_sub_cues(sub_cues, ingest, self._font_path, geometry)
            manifest = ReviewProjectManifest(
                aweme_id=spec.aweme_id,
                generation=spec.generation,
                revision_id=revision,
                source=source_snapshot,
                script_version=script.version,
                voice=spec.voice,
                model=self._model,
                engine=engine,
                duration_ms=ingest.duration_ms,
                width=ingest.width,
                height=ingest.height,
                fps=ingest.fps,
                video=video,
                mixed_audio=mixed,
                bgm=bgm,
                vocals=vocals,
                mix_levels=dub.levels,
                font=font,
                script=asset_bytes(script.model_dump_json().encode(), ".json"),
                dub=asset_bytes(
                    doc.model_copy(update={"segments": tuple(copied_segments)})
                    .model_dump_json()
                    .encode(),
                    ".json",
                ),
                subtitles=asset_bytes(source_subs.model_dump_json().encode(), ".json"),
                html=asset_bytes(
                    project_html(
                        cues,
                        video,
                        mixed,
                        font,
                        source_subs,
                        ingest,
                        font_path=self._font_path,
                        caption_color=settings.get("caption_color"),
                        cover_color=settings.get("cover_color"),
                        cover_opacity_pct=settings.get("cover_opacity_pct"),
                        geometry=geometry,
                        watermarks=source_subs.watermarks,
                        caption_mode=caption_mode,
                        sub_cues=sub_cues,
                    ),
                    ".html",
                ),
                srt=asset_bytes(
                    srt_document(sub_cues if sub_track is not None else cues), ".srt"
                ),
                cues=tuple(cues),
                caption_mode=caption_mode,
                sub_cues=sub_cues,
                source_region=source_subs.region,
                source_cues=tuple((c.start_ms, c.end_ms) for c in source_subs.cues),
                watermarks=source_subs.watermarks,
                watermark_templates=source_subs.watermark_templates,
                watermark_method=source_subs.watermark_method,
                **settings,
            )
            data = manifest.model_dump_json().encode()
            key = f"review/{spec.aweme_id}/g{spec.generation}/r{revision}/manifest.json"
            self._store.put_immutable_bytes(key, data)
            head = ReviewHead(
                aweme_id=spec.aweme_id,
                generation=spec.generation,
                revision_id=revision,
                manifest_key=key,
                manifest_sha256=checksum(data),
                source=source_snapshot,
            )
            try:
                self._store.compare_and_swap(head_key, head.model_dump_json().encode(), None)
            except StorageConflictError:
                # Another initial writer (or a person's revision) already won. Never reset it.
                resolve_project(self._store, head_key)
        return ProjectRef(project_key=head_key)


def read_manifest(raw: bytes, *, tolerant: bool = False) -> ReviewProjectManifest:
    """Strict by default: an unknown field is an error. `tolerant` ignores fields this code does
    not know, for read-only callers that use only the fields they know (the final render, which
    renders the stored HTML). Checksums and the manifest's own validators still apply. Never
    use it before writing a manifest: the unknown fields would be dropped from the new one."""
    return ReviewProjectManifest.model_validate_json(raw, extra="ignore" if tolerant else None)


def resolve_project(store: ObjectStore, head_key: str, *, tolerant: bool = False):
    data, etag = store.read_version(head_key)
    head = ReviewHead.model_validate_json(data)
    if head_key != project_head_key(head.aweme_id, head.generation):
        raise ValueError("HEAD path differs from identity")
    raw = store.get_bytes(head.manifest_key, produced_by="review_project")
    if checksum(raw) != head.manifest_sha256:
        raise ValueError("manifest checksum mismatch")
    manifest = read_manifest(raw, tolerant=tolerant)
    if (manifest.aweme_id, manifest.generation, manifest.revision_id, manifest.source) != (
        head.aweme_id,
        head.generation,
        head.revision_id,
        head.source,
    ):
        raise ValueError("HEAD and manifest differ")
    return head, manifest, etag


def asset_filename(asset: ReviewAsset) -> str:
    # Immutable HTML bytes are dependencies, not additional root compositions.
    name = Path(asset.key).name
    return name + ".blob" if name.endswith(".html") else name


def archive_html_dependencies(folder: Path) -> None:
    """Retain exact old machine-owned copies without exposing extra entry points."""
    for path in folder.glob("*.html"):
        if len(path.stem) != 64 or any(c not in "0123456789abcdef" for c in path.stem):
            continue
        if path.is_symlink() or checksum(path.read_bytes()) != path.stem:
            raise ValueError("modified HTML dependency; preserve it for inspection")
        archive = path.with_name(path.name + ".blob")
        if archive.is_symlink() or (archive.exists() and archive.read_bytes() != path.read_bytes()):
            raise ValueError("HTML dependency archive differs")
        path.rename(archive)


def materialize_project(store: ObjectStore, head_key: str, folder: Path):
    """Cold-open from HEAD; gather every dependency, verifying its bytes."""
    head, manifest, etag = resolve_project(store, head_key)
    folder.mkdir(parents=True, exist_ok=True)
    assets = (
        [
            getattr(manifest, name)
            for name in (
                "video",
                "mixed_audio",
                "bgm",
                "font",
                "script",
                "dub",
                "subtitles",
                "html",
                "srt",
            )
        ]
        + [c.clip for c in manifest.cues if c.clip is not None]
        + list(manifest.studio_files.values())
    )
    for asset in assets:
        path = folder / asset_filename(asset)
        store.download_file(asset.key, path, produced_by="review_project")
        with path.open("rb") as src:
            if hashlib.file_digest(src, "sha256").hexdigest() != asset.sha256:
                raise ValueError("asset checksum mismatch")
    for name, asset in manifest.studio_files.items():
        path = folder / name
        if not path.resolve().is_relative_to(folder.resolve()) or any(
            parent.is_symlink() for parent in [path, *path.parents]
        ):
            raise ValueError("unsafe Studio projection path")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((folder / asset_filename(asset)).read_bytes())
    (folder / "index.html").write_bytes((folder / asset_filename(manifest.html)).read_bytes())
    archive_html_dependencies(folder)
    (folder / "captions.srt").write_bytes((folder / Path(manifest.srt.key).name).read_bytes())
    (folder / "manifest.json").write_text(manifest.model_dump_json())
    (folder / "head.json").write_text(head.model_dump_json())
    return manifest, etag
