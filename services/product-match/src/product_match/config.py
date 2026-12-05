"""Settings, read from the environment only (the host worker passes them in; no dotenv file is
read). The LLM is the Localizer's: the same `OPENROUTER_*`, `LOCALIZER_MODEL` and
`LOCALIZER_REASONING` names and defaults as `services/localization/src/localization/config.py`.
Credentials are `SecretStr`, so a repr or a validation error never prints them."""

from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# <repo>/services/product-match/src/product_match/config.py -> <repo>/src/Douyin_Spider
DEFAULT_SPIDER_DIR = Path(__file__).resolve().parents[4] / "src" / "Douyin_Spider"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", hide_input_in_errors=True)

    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    openrouter_api_key: SecretStr | None = None
    localizer_model: str | None = None
    # `off` asks for the answer only (reasoning disabled in the request); `default` sends the
    # plain request.
    localizer_reasoning: Literal["off", "default"] = "off"

    # The parser's Redis; the cookie is read from `douyin:cookie:current`.
    redis_url: SecretStr | None = None
    douyin_spider_dir: Path = DEFAULT_SPIDER_DIR

    @field_validator("openrouter_base_url")
    @classmethod
    def _https_without_credentials(cls, value: str) -> str:
        # The bearer key goes to this URL: never in the clear, never to a URL that embeds a login.
        parts = urlsplit(value)
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            raise ValueError("OPENROUTER_BASE_URL must be an https URL without credentials")
        return value
