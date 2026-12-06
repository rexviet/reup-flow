"""Providers are picked by name, and a bad name or missing settings fail at start."""

import pytest
from pydantic import ValidationError

from localization.config import ConfigError
from localization.outfit.muse2api import Muse2ApiProvider
from localization.outfit.providers import ImageProvider, VideoProvider
from localization.outfit.registry import build_image_provider, build_video_provider
from localization.outfit.settings import OutfitSettings


def _settings(monkeypatch: pytest.MonkeyPatch, **env: str) -> OutfitSettings:
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    return OutfitSettings()


@pytest.mark.parametrize("build", [build_image_provider, build_video_provider])
def test_an_unknown_provider_name_fails_at_build_time(build) -> None:
    with pytest.raises(ConfigError, match="unknown .* provider 'veo'; known: muse2api"):
        build("veo", OutfitSettings())


@pytest.mark.parametrize("build", [build_image_provider, build_video_provider])
def test_muse2api_without_its_url_or_key_fails_at_build_time(
    build, monkeypatch: pytest.MonkeyPatch
) -> None:
    with pytest.raises(ConfigError, match="MUSE2API_BASE_URL and MUSE2API_API_KEY"):
        build("muse2api", _settings(monkeypatch, MUSE2API_BASE_URL="http://localhost:8010"))
    monkeypatch.delenv("MUSE2API_BASE_URL")
    with pytest.raises(ConfigError, match="MUSE2API_BASE_URL and MUSE2API_API_KEY"):
        build("muse2api", _settings(monkeypatch, MUSE2API_API_KEY="k"))


def test_muse2api_needs_an_http_url(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(monkeypatch, MUSE2API_BASE_URL="localhost:8010", MUSE2API_API_KEY="k")
    with pytest.raises(ConfigError, match="http"):
        build_image_provider("muse2api", settings)


def test_muse2api_is_both_an_image_and_a_video_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(
        monkeypatch, MUSE2API_BASE_URL="http://localhost:8010", MUSE2API_API_KEY="k"
    )
    image = build_image_provider(" Muse2API ", settings)
    video = build_video_provider("muse2api", settings)
    assert isinstance(image, Muse2ApiProvider) and isinstance(image, ImageProvider)
    assert isinstance(video, Muse2ApiProvider) and isinstance(video, VideoProvider)


def test_a_video_timeout_must_stay_below_the_job_lease(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ValidationError):
        _settings(monkeypatch, MUSE2API_VIDEO_TIMEOUT_SECONDS="1800")
    monkeypatch.delenv("MUSE2API_VIDEO_TIMEOUT_SECONDS")
    assert OutfitSettings().muse2api_video_timeout_seconds == 1200


def test_a_rejected_setting_is_not_echoed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MUSE2API_POLL_SECONDS", "secret-looking-value")
    with pytest.raises(ValidationError) as raised:
        OutfitSettings()
    assert "secret-looking-value" not in str(raised.value)
