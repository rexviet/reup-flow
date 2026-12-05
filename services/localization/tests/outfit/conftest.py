import pytest

from localization.outfit.settings import OutfitSettings


@pytest.fixture(autouse=True)
def clean_outfit_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """The developer's real environment must not leak into a test's `OutfitSettings()`."""
    for name in OutfitSettings.model_fields:
        monkeypatch.delenv(name.upper(), raising=False)
