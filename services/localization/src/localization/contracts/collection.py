"""A collection's render settings, as one run sees them.

The starter reads the video's collection when it dispatches the run and captures its
settings here, in the workflow input: editing the collection afterwards never changes
a run already started. The review project copies them into its manifest, so a Studio
save or a revoice, which rebuild the project from the manifest alone, keep them too.

Every type mirrors a CHECK on `public.collections`
(services/downloader/migrations/261114-collections.sql): what the table cannot hold is
refused here as well, so a hand-edited payload cannot carry it either.
"""

import math
from typing import Annotated

from pydantic import Field

from localization.contracts.base import Contract
from localization.contracts.ids import Sha256, SourceKey

# Lower case only: the DB stores colours lower case, and one spelling per colour keeps
# the spec hash of a render stable.
HexColor = Annotated[str, Field(pattern=r"^#[0-9a-f]{6}$")]
# A whole percentage, as `Cover.opacity_pct`: no float lands in a spec.
OpacityPct = Annotated[int, Field(ge=0, le=100)]
MAX_MUSIC_OFFSET_DB = 24.0
# Steps of 0.5 dB, exact in binary, as the DB allows.
MusicOffsetDb = Annotated[
    float,
    Field(ge=-MAX_MUSIC_OFFSET_DB, le=MAX_MUSIC_OFFSET_DB, multiple_of=0.5, allow_inf_nan=False),
]
# The music's volume, a whole percentage of the level the balance sets (100 keeps it).
BgmVolumePct = Annotated[int, Field(ge=10, le=200)]
# The original voice under the dub, a whole percentage of the dub's loudness (0 leaves it
# out of the quiet layer; sung spans keep it in full regardless).
OriginalVoicePct = Annotated[int, Field(ge=0, le=100)]
CollectionId = Annotated[
    str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
]
# Where the cover box goes, as whole percentages of the frame (`activities.cover_geometry`):
# the shift of its centre (of the height, positive is down), its width and its height.
CoverOffsetPct = Annotated[int, Field(ge=-50, le=50)]
CoverWidthPct = Annotated[int, Field(ge=20, le=100)]
CoverHeightPct = Annotated[int, Field(ge=3, le=50)]
# The caption font size, a whole percentage of the frame height.
CaptionSizePct = Annotated[int, Field(ge=1, le=10)]
# The caption colour of a run whose collection sets none, in both delivery modes.
DEFAULT_CAPTION_COLOR = "#ffff00"


def music_offset_db(bgm_volume_pct: int | None, legacy_offset_db: float | None = None) -> float:
    """The dB the music moves from where the balance puts it: the volume percentage as a
    gain, else the offset a run or project from before the percentage carries, else 0."""
    if bgm_volume_pct is not None:
        return 20 * math.log10(bgm_volume_pct / 100)
    return legacy_offset_db or 0.0


def original_voice_share(original_voice_pct: int | None, default: float) -> float:
    """The original voice's loudness as a fraction of the dub's: the collection's
    percentage, else the worker's default."""
    return default if original_voice_pct is None else original_voice_pct / 100


# A collection holds at most this many watermark images (the downloader refuses more).
MAX_WATERMARKS = 10


class WatermarkTemplate(Contract):
    """One of a collection's watermark images (`collection_watermarks`): a PNG in the
    object store, the sha256 of its bytes, and the height of the frame it was cut from,
    which sets the size it is searched at on a video of another height."""

    key: SourceKey
    sha256: Sha256
    frame_height: Annotated[int, Field(gt=0)]


class CollectionSnapshot(Contract):
    """`None` means the collection leaves that setting to the default: the worker's
    configured cover, the yellow caption, the music as the balance sets it, the original
    voice at the worker's share."""

    id: CollectionId
    name: Annotated[str, Field(min_length=1, max_length=200)]
    bgm_volume_pct: BgmVolumePct | None = None
    original_voice_pct: OriginalVoicePct | None = None
    # Replaced by `bgm_volume_pct`. Kept so the input of a run started before it still
    # reads, and mixes as it would have; the starter no longer sets it.
    bgm_offset_db: MusicOffsetDb | None = None
    caption_color: HexColor | None = None
    cover_color: HexColor | None = None
    cover_opacity_pct: OpacityPct | None = None
    # `None` keeps the box found from the source subtitles.
    cover_offset_pct: CoverOffsetPct | None = None
    cover_width_pct: CoverWidthPct | None = None
    cover_height_pct: CoverHeightPct | None = None
    caption_size_pct: CaptionSizePct | None = None
    # The images whose watermarks the run blurs. None, and nothing is looked for.
    watermarks: Annotated[tuple[WatermarkTemplate, ...], Field(max_length=MAX_WATERMARKS)] = ()
