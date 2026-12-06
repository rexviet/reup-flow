"""Providers by name. `OUTFIT_DEFAULT_IMAGE_PROVIDER` and `OUTFIT_DEFAULT_VIDEO_PROVIDER` (and
a project's own choice) name one of these; adding a provider (Veo) is a new entry here, with no change
to the step functions or the worker loop. An unknown name or a provider missing its
settings fails when the worker starts, not on the first job."""

from collections.abc import Callable

import httpx

from localization.config import ConfigError
from localization.outfit.muse2api import Muse2ApiProvider
from localization.outfit.providers import ImageProvider, VideoProvider
from localization.outfit.settings import OutfitSettings

type Factory[T] = Callable[[OutfitSettings, httpx.AsyncClient | None], T]

IMAGE_PROVIDERS: dict[str, Factory[ImageProvider]] = {
    "muse2api": Muse2ApiProvider.from_settings,
}
VIDEO_PROVIDERS: dict[str, Factory[VideoProvider]] = {
    "muse2api": Muse2ApiProvider.from_settings,
}


def _pick[T](kind: str, registry: dict[str, Factory[T]], name: str) -> Factory[T]:
    factory = registry.get(name.strip().lower())
    if factory is None:
        known = ", ".join(sorted(registry))
        raise ConfigError(f"unknown {kind} provider {name!r}; known: {known}")
    return factory


def build_image_provider(
    name: str, settings: OutfitSettings, http: httpx.AsyncClient | None = None
) -> ImageProvider:
    return _pick("image", IMAGE_PROVIDERS, name)(settings, http)


def build_video_provider(
    name: str, settings: OutfitSettings, http: httpx.AsyncClient | None = None
) -> VideoProvider:
    return _pick("video", VIDEO_PROVIDERS, name)(settings, http)
