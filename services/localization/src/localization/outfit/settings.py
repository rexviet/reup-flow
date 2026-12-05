"""Settings of the outfit worker's providers, from the environment. The muse2api key lives
only here, in the worker's environment: never in the web bundle or the downloader."""

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

# The downloader's outfit job lease. A provider call must give up before it runs out.
JOB_LEASE_SECONDS = 30 * 60


class OutfitSettings(BaseSettings):
    # `hide_input_in_errors`: a rejected value may be the key itself.
    model_config = SettingsConfigDict(extra="ignore", hide_input_in_errors=True)

    muse2api_base_url: str | None = None
    muse2api_api_key: SecretStr | None = None
    # One HTTP request. An image edit is answered synchronously and muse2api allows it
    # 240 s upstream plus up to 60 s to get an account, so this is well above that.
    muse2api_request_timeout_seconds: float = Field(default=600.0, gt=0)
    # A whole video generation, submit to download, polled every `poll` seconds. Past it the
    # same task is still polled (the lease is renewed meanwhile), never submitted again...
    muse2api_video_timeout_seconds: float = Field(default=20 * 60.0, gt=0, lt=JOB_LEASE_SECONDS)
    # ...until this hard cap, when the job fails with the task id. A paid task is never
    # resubmitted automatically: only the user's Regenerate pays for another.
    muse2api_video_max_wait_seconds: float = Field(default=60 * 60.0, gt=0)
    # How long a paid image edit answered with a URL is fetched again after a dropped
    # download before the job fails. Fetching costs nothing; editing again would.
    muse2api_image_download_seconds: float = Field(default=5 * 60.0, gt=0)
    muse2api_poll_seconds: float = Field(default=5.0, gt=0)
    # How long to wait after muse2api says the key or the muse.ai account is rate limited
    # or out of quota.
    muse2api_rate_limit_backoff_seconds: float = Field(default=15 * 60.0, gt=0)


def load_outfit_settings() -> OutfitSettings:
    return OutfitSettings()
