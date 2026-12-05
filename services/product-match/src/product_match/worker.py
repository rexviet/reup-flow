"""`product-match-worker`: the host process that answers the downloader's product match requests.

One request at a time: claim (`POST /internal/product-matches/claim`, every 5 seconds while there
is nothing to do), run the matcher in this process, post the output or a one-line error under the
claim it was given (`POST /internal/product-matches/:id/result`). SigLIP and OWLv2 are loaded once
at start; the Douyin cookie is read from Redis for each request, so a cookie swapped by the
extension is picked up without a restart.

Settings come from `docker compose config`, as for the other host workers
(`scripts/lib/host-voice-env.mjs`): the downloader's `API_KEY` and `REDIS_URL`, the Localizer's
`OPENROUTER_*` and `LOCALIZER_*`, with the container addresses replaced by the loopback ports Docker
publishes. No secret is copied into a file, the ecosystem file or pm2's saved state.

On SIGTERM or SIGINT the request in hand is finished and posted, then the process leaves; a second
signal ends it at once and the request's lease runs out (the downloader then hands it out again,
at most 3 times in all). The downloader's lease is 10 minutes, so pm2's `kill_timeout` matches it.
"""

import fcntl
import json
import logging
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import IO, Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from PIL import Image
from pydantic import ValidationError

from product_match import cli
from product_match.config import Settings
from product_match.crop import owlv2_detect
from product_match.douyin_search import CookieError, SearchError, open_searcher
from product_match.keywords import KeywordError, ProductInfo, generate_keywords
from product_match.pipeline import Deps, Options, match_product
from product_match.rank import load_image, siglip_embed

log = logging.getLogger("product-match-worker")

# <repo>/services/product-match/src/product_match/worker.py -> <repo>
REPO_ROOT = Path(__file__).resolve().parents[4]
# In the venv every run of the worker uses (gitignored), not under $TMPDIR: a pm2 daemon started
# by launchd and a shell see different temp folders, so a lock there would not see the other.
LOCK_PATH = REPO_ROOT / "services/product-match/.venv/product-match-worker.lock"

POLL_SECONDS = 5
RESULT_ATTEMPTS = 3
RESULT_RETRY_SECONDS = 10.0
# The downloader takes up to 2000 characters; the reason fits in far less.
MAX_ERROR_CHARS = 500
MAX_IMAGE_BYTES = 10 * 1024 * 1024
CLAIM_TIMEOUT = httpx.Timeout(30.0, connect=5.0)
# The downloader copies every candidate's cover into storage before it answers (up to 144 covers,
# 6 at a time, up to 15 s each: 360 s, plus the writes). With the matcher's own worst case (9
# rounds of 20 s cover downloads, pipeline.py COVER_DOWNLOADS, and ~16 s of search pauses) that is
# ~560 s: long, but inside the 10-minute lease.
RESULT_TIMEOUT = httpx.Timeout(540.0, connect=5.0)

# The hosts the downloader accepts for a match's `image_url` (products.schemas.ts). The worker
# downloads the image, so it checks again rather than trust what is stored.
SHOPEE_IMAGE_HOSTS = ("cf.shopee.vn",)
SHOPEE_IMAGE_DOMAINS = ("susercontent.com",)


class ConfigError(RuntimeError):
    pass


class ProductImageError(RuntimeError):
    pass


class DownloaderError(RuntimeError):
    pass


class ResultError(RuntimeError):
    pass


# Settings.


def _published(config: dict, service: str, target: int, fallback: int) -> str:
    for p in config.get("services", {}).get(service, {}).get("ports") or []:
        if int(p.get("target", 0)) == target and p.get("published"):
            return str(p["published"])
    return str(fallback)


def _on_loopback(url: str, port: str) -> str:
    parts = urlsplit(url)
    userinfo = parts.netloc.rpartition("@")[0]
    netloc = f"{userinfo}@127.0.0.1:{port}" if userinfo else f"127.0.0.1:{port}"
    return urlunsplit(parts._replace(netloc=netloc))


def compose_env(config: dict) -> dict[str, str]:
    """The worker's environment from a parsed `docker compose config --format json`."""
    services = config.get("services", {})
    nest = services.get("nest", {}).get("environment")
    if not nest:
        raise ConfigError("docker compose config has no nest environment")
    agents = services.get("worker-agents", {}).get("environment") or {}

    env = {"DOWNLOADER_URL": f"http://127.0.0.1:{_published(config, 'nest', 3000, 3300)}"}
    for key, source in (
        ("API_KEY", nest),
        ("REDIS_URL", nest),
        ("OPENROUTER_BASE_URL", agents),
        ("OPENROUTER_API_KEY", agents),
        ("LOCALIZER_MODEL", agents),
        ("LOCALIZER_REASONING", agents),
    ):
        value = source.get(key)
        if value not in (None, ""):
            env[key] = str(value)
    if "REDIS_URL" in env:
        env["REDIS_URL"] = _on_loopback(env["REDIS_URL"], _published(config, "redis", 6379, 6379))
    return env


def read_compose() -> dict:
    done = subprocess.run(
        ["docker", "compose", "config", "--format", "json"],
        cwd=REPO_ROOT,
        capture_output=True,
        check=False,
        text=True,
    )
    if done.returncode != 0:
        # Its stderr is not echoed: it can quote the dotenv file.
        raise ConfigError(f"docker compose config failed (exit {done.returncode})")
    try:
        return json.loads(done.stdout)
    except ValueError:
        raise ConfigError("docker compose config did not print JSON") from None


def single_instance(path: Path = LOCK_PATH) -> IO[str]:
    """An exclusive lock held for the life of the process: a second worker (a stray manual run
    next to pm2's) stops at start instead of claiming with the same cookie."""
    handle = open(path, "a")  # noqa: SIM115 - held open until the process exits
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise ConfigError(
            f"another product-match-worker is already running (lock {path})"
        ) from None
    return handle


# The product image.


def is_shopee_image_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    host = parts.hostname or ""
    return (
        parts.scheme == "https"
        and port is None
        and not parts.username
        and not parts.password
        and (
            host in SHOPEE_IMAGE_HOSTS or any(host.endswith(f".{d}") for d in SHOPEE_IMAGE_DOMAINS)
        )
    )


def fetch_product_image(url: str, http: httpx.Client) -> Image.Image:
    """The product's main image: a Shopee image host only, no redirect, at most 10 MB."""
    if not is_shopee_image_url(url):
        raise ProductImageError("the product image is not a Shopee image URL")
    try:
        with http.stream("GET", url, follow_redirects=False) as response:
            if response.status_code != 200:
                raise ProductImageError(
                    f"could not download the product image (HTTP {response.status_code})"
                )
            if not response.headers.get("content-type", "").startswith("image/"):
                raise ProductImageError(
                    "the product image URL answered with something that is not an image"
                )
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > MAX_IMAGE_BYTES:
                    raise ProductImageError(
                        f"the product image is larger than {MAX_IMAGE_BYTES // (1024 * 1024)} MB"
                    )
    except httpx.HTTPError as exc:
        raise ProductImageError(
            f"could not download the product image: {type(exc).__name__}"
        ) from None
    try:
        return load_image(bytes(data))
    except Exception:  # noqa: BLE001 - any decoding failure is the same answer
        raise ProductImageError("the product image could not be decoded") from None


# Running one request.


def describe(exc: BaseException) -> str:
    """The error sent to the downloader. Our own errors carry a reason written for it; any other
    error's text may hold a signed URL, a cookie or a reply, so only its type and place."""
    if isinstance(exc, (CookieError, SearchError, KeywordError, ProductImageError, ResultError)):
        text = str(exc).strip()
    else:
        text = f"unexpected {type(exc).__name__} at {cli._where(exc)}"
    return text[:MAX_ERROR_CHARS] or type(exc).__name__


class MatchRunner:
    """Product (as the downloader stores it) in, the matcher's output out. `deps` builds the
    matcher's collaborators for one request: the cookie is read then, the models are shared."""

    def __init__(self, settings: Settings | None, http: httpx.Client, deps: Callable[[], Deps]):
        self.settings = settings
        self.http = http
        self.deps = deps

    def __call__(self, product: dict) -> dict:
        info = ProductInfo(
            name=product["name"],
            category=product.get("category") or "",
            price=product.get("price"),
        )
        image = fetch_product_image(product.get("image_url") or "", self.http)
        return match_product(info, image, self.deps(), Options())


def deps_factory(settings: Settings, http: httpx.Client) -> Callable[[], Deps]:
    def make() -> Deps:
        searcher = open_searcher(settings.douyin_spider_dir, cli._cookie(settings))
        return Deps(
            keywords=lambda p: generate_keywords(p, settings),
            search=searcher.search,
            detect=owlv2_detect,
            fetch_image=cli._fetcher(http),
            embed=siglip_embed,
        )

    return make


def load_models() -> None:
    """Loads SigLIP and OWLv2 now (the first run downloads them), not on the first request."""
    blank = Image.new("RGB", (64, 64), "white")
    siglip_embed([blank])
    owlv2_detect(blank, "a product")


# The downloader.


class DownloaderApi:
    def __init__(
        self, client: httpx.Client, api_key: str, retry_pause: float = RESULT_RETRY_SECONDS
    ):
        self.client = client
        self.headers = {"X-Api-Key": api_key}
        self.retry_pause = retry_pause

    def claim(self) -> dict | None:
        response = self.client.post(
            "/internal/product-matches/claim", headers=self.headers, timeout=CLAIM_TIMEOUT
        )
        if response.status_code != 200:
            raise DownloaderError(f"claim answered HTTP {response.status_code}")
        match = response.json().get("match")
        if match is None:
            return None
        if not isinstance(match.get("id"), str) or not isinstance(match.get("claim"), str):
            raise DownloaderError("claim answered without an id and a claim")
        return match

    def post_result(self, match_id: str, body: dict) -> int | None:
        """Status of the last answer; None when it is not known.

        Sends again only when the downloader certainly did not take the request: it could not be
        reached, or it answered 5xx (its handler has finished). Never after a read timeout: the
        downloader may still be storing the first copy, and a second copy under the same claim
        writes, then removes, the same cover objects."""
        status = None
        for attempt in range(RESULT_ATTEMPTS):
            if attempt:
                time.sleep(self.retry_pause)
            try:
                response = self.client.post(
                    f"/internal/product-matches/{match_id}/result",
                    headers=self.headers,
                    json=body,
                    timeout=RESULT_TIMEOUT,
                )
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                status = None
                log.warning("match %s: result not delivered: %s", match_id, type(exc).__name__)
                continue
            except httpx.TransportError as exc:
                log.warning(
                    "match %s: no answer to the result (%s); not sent again",
                    match_id,
                    type(exc).__name__,
                )
                return None
            status = response.status_code
            if status < 500:
                return status
            log.warning("match %s: result answered HTTP %s", match_id, status)
        return status


class Worker:
    def __init__(
        self,
        api: DownloaderApi,
        run: Callable[[dict], dict],
        stop: threading.Event | None = None,
        wait: Callable[[float], Any] | None = None,
    ):
        self.api = api
        self.run = run
        self.stop = stop or threading.Event()
        self.wait = wait or self.stop.wait
        self._claim_error: str | None = None

    def step(self) -> bool:
        """One claim; True when a request was handled."""
        try:
            match = self.api.claim()
        except Exception as exc:  # noqa: BLE001 - the downloader may be down; try again later
            reason = str(exc) if isinstance(exc, DownloaderError) else type(exc).__name__
            if reason != self._claim_error:
                log.warning("claim failed: %s", reason)
                self._claim_error = reason
            return False
        if self._claim_error is not None:
            log.info("claim works again")
            self._claim_error = None
        if match is None:
            return False

        match_id, claim = match["id"], match["claim"]
        log.info("match %s: started (attempt %s)", match_id, match.get("attempts"))
        try:
            output = self.run(match.get("product") or {})
            try:
                json.dumps(output, allow_nan=False)
            except ValueError:
                # The downloader takes finite numbers only, and httpx cannot even encode NaN.
                raise ResultError(
                    "the matcher's output holds a number that is not finite (NaN or infinity)"
                ) from None
            body = {"claim": claim, **output}
            log.info("match %s: %d candidates", match_id, len(output.get("candidates", [])))
        except Exception as exc:  # noqa: BLE001 - every failure is reported, the loop goes on
            body = {"claim": claim, "error": describe(exc)}
            log.warning("match %s: failed: %s", match_id, body["error"])
        try:
            self._deliver(match_id, body)
        except Exception as exc:  # noqa: BLE001 - a request that cannot be answered waits for its lease
            log.warning("match %s: result not delivered: %s", match_id, describe(exc))
        return True

    def _deliver(self, match_id: str, body: dict) -> None:
        status = self.api.post_result(match_id, body)
        if status == 200:
            log.info("match %s: %s", match_id, "error delivered" if "error" in body else "done")
        elif status == 409:
            log.warning(
                "match %s: claim not current (finished elsewhere or lease expired)", match_id
            )
        elif status in (400, 413) and "error" not in body:
            # The result itself is refused: sending it again cannot help, so end the request
            # now instead of leaving it to the lease and two more searches.
            log.warning("match %s: result refused (HTTP %s)", match_id, status)
            self._deliver(
                match_id,
                {
                    "claim": body["claim"],
                    "error": f"the downloader refused the result (HTTP {status})",
                },
            )
        else:
            log.warning(
                "match %s: result not delivered (%s); the lease will run out", match_id, status
            )

    def run_forever(self) -> None:
        while not self.stop.is_set():
            if not self.step() and not self.stop.is_set():
                self.wait(POLL_SECONDS)
        log.info("stopped")


def install_signal_handlers(stop: threading.Event) -> None:
    def handle(signum, frame):
        log.info("%s: finishing the request in hand, then stopping", signal.Signals(signum).name)
        stop.set()
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.signal(signal.SIGINT, signal.default_int_handler)

    signal.signal(signal.SIGTERM, handle)
    signal.signal(signal.SIGINT, handle)


def main() -> int:
    logging.basicConfig(
        stream=sys.stdout, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s"
    )
    # httpx logs every request URL at INFO, and a cover URL is signed.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        lock = single_instance()
        env = compose_env(read_compose())
    except ConfigError as exc:
        log.error("%s", exc)
        return 1
    if "API_KEY" not in env:
        log.error("the downloader's API_KEY is not set in docker compose config")
        return 1
    try:
        settings = Settings(
            **{k.lower(): v for k, v in env.items() if k not in ("API_KEY", "DOWNLOADER_URL")}
        )
    except ValidationError as exc:
        names = ", ".join(str(e["loc"][0]) for e in exc.errors() if e.get("loc"))
        log.error("invalid settings: %s", names)
        return 1

    stop = threading.Event()
    install_signal_handlers(stop)
    log.info("loading models")
    load_models()
    with (
        httpx.Client(timeout=httpx.Timeout(cli.COVER_TIMEOUT_SECONDS, connect=5)) as http,
        httpx.Client(base_url=env["DOWNLOADER_URL"]) as downloader,
    ):
        worker = Worker(
            DownloaderApi(downloader, env["API_KEY"]),
            MatchRunner(settings, http, deps_factory(settings, http)),
            stop=stop,
        )
        log.info("polling %s every %s s", env["DOWNLOADER_URL"], POLL_SECONDS)
        worker.run_forever()
    lock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
