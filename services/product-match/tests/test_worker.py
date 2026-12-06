"""The host worker: claim from the downloader, run the matcher, post the result or a short error.

The downloader is an `httpx.MockTransport` that records every request; the matcher is a fake, so
no model, Douyin or Redis is touched."""

import io
import json
import threading

import httpx
import pytest
from PIL import Image

from product_match import worker
from product_match.douyin_search import SearchError

API_KEY = "k" * 24
BASE = "http://127.0.0.1:3300"
MATCH_ID = "11111111-2222-4333-8444-555555555555"
CLAIM = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
PRODUCT = {
    "name": "Máy xay ăn dặm Bear BFM-045KN",
    "category": "Mẹ & Bé",
    "price": 599000,
    "image_url": "https://down-vn.img.susercontent.com/file/vn-11134207-abc",
    "link": None,
}
OUTPUT = {
    "queries": ["小熊 辅食机", "小熊 辅食机 BFM-045KN"],
    "tokens": {"brand": ["小熊"], "model": ["BFM-045KN"]},
    "crop": {"query": "a baby food maker", "boxes": 1, "top_score": 0.5, "fallback": False},
    "candidates": [],
}


def claimed(product=PRODUCT):
    return {"match": {"id": MATCH_ID, "claim": CLAIM, "product": product, "attempts": 1}}


class FakeDownloader:
    """Answers claim and result from queues; records every request it gets."""

    def __init__(self, claims, results=None):
        self.claims = list(claims)
        self.results = list(results or [])
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.path == "/internal/product-matches/claim":
            if self.claim_calls() > 20:
                pytest.fail("the worker keeps claiming: it does not stop")  # not an Exception
            answer = self.claims.pop(0) if self.claims else {"match": None}
            if isinstance(answer, Exception):
                raise answer
            return httpx.Response(200, json=answer)
        if request.url.path == f"/internal/product-matches/{MATCH_ID}/result":
            answer = self.results.pop(0) if self.results else 200
            if isinstance(answer, Exception):
                raise answer
            return httpx.Response(answer, json={"state": "done"})
        return httpx.Response(404)

    def posted(self) -> list[dict]:
        return [json.loads(r.content) for r in self.requests if r.url.path.endswith("/result")]

    def claim_calls(self) -> int:
        return sum(r.url.path.endswith("/claim") for r in self.requests)


def make(fake, run, **kw):
    client = httpx.Client(base_url=BASE, transport=httpx.MockTransport(fake))
    api = worker.DownloaderApi(client, API_KEY, retry_pause=0)
    return worker.Worker(api, run, **kw)


def test_an_empty_claim_runs_nothing_and_sleeps_the_poll_interval():
    fake = FakeDownloader([{"match": None}])
    runs = []
    stop = threading.Event()
    waits = []

    def wait(seconds):
        waits.append(seconds)
        assert len(waits) == 1, "the loop must end once stop is set"
        stop.set()  # one round is enough
        return True

    w = make(fake, runs.append, stop=stop, wait=wait)
    w.run_forever()
    assert runs == []
    assert waits == [worker.POLL_SECONDS] and worker.POLL_SECONDS == 5
    assert fake.claim_calls() == 1
    assert fake.requests[0].method == "POST"
    assert fake.requests[0].headers["X-Api-Key"] == API_KEY


def test_a_result_is_posted_under_the_claim_it_was_given():
    fake = FakeDownloader([claimed()])
    seen = []

    def run(product):
        seen.append(product)
        return OUTPUT

    assert make(fake, run).step() is True
    assert seen == [PRODUCT]
    result = [r for r in fake.requests if r.url.path.endswith("/result")]
    assert len(result) == 1 and result[0].headers["X-Api-Key"] == API_KEY
    assert fake.posted() == [{"claim": CLAIM, **OUTPUT}]


def test_a_pipeline_error_posts_a_short_error_and_the_loop_goes_on():
    fake = FakeDownloader([claimed(), claimed()])
    calls = []

    def run(product):
        calls.append(1)
        if len(calls) == 1:
            raise SearchError("Douyin asked for a captcha (risk control)")
        return OUTPUT

    w = make(fake, run)
    assert w.step() is True
    assert w.step() is True
    assert fake.posted() == [
        {"claim": CLAIM, "error": "Douyin asked for a captcha (risk control)"},
        {"claim": CLAIM, **OUTPUT},
    ]


def test_an_unexpected_error_reports_its_type_and_place_never_its_text():
    fake = FakeDownloader([claimed()])

    def run(product):
        raise RuntimeError("GET https://v.douyin.com/x?X-Bogus=SECRETSIG&sessionid=COOKIEVALUE")

    make(fake, run).step()
    (body,) = fake.posted()
    assert body["claim"] == CLAIM
    assert body["error"].startswith("unexpected RuntimeError at test_worker.py:")
    assert "SECRETSIG" not in body["error"] and "COOKIEVALUE" not in body["error"]


def test_an_error_is_cut_to_the_size_the_downloader_takes():
    fake = FakeDownloader([claimed()])

    def run(product):
        raise SearchError("x" * 5000)

    make(fake, run).step()
    (body,) = fake.posted()
    assert 0 < len(body["error"]) <= worker.MAX_ERROR_CHARS <= 2000


def test_a_refused_result_is_answered_with_an_error_not_left_to_the_lease():
    # 400/413: the result itself is wrong, so sending it again cannot help.
    fake = FakeDownloader([claimed()], results=[400, 200])
    make(fake, lambda p: OUTPUT).step()
    posted = fake.posted()
    assert posted[0] == {"claim": CLAIM, **OUTPUT}
    assert posted[1] == {"claim": CLAIM, "error": "the downloader refused the result (HTTP 400)"}


def test_an_error_the_downloader_also_refuses_is_not_sent_again():
    fake = FakeDownloader([claimed()], results=[400, 400, 200])
    make(fake, lambda p: OUTPUT).step()
    assert len(fake.posted()) == 2


def test_a_non_finite_score_is_reported_as_an_error_and_the_loop_goes_on():
    fake = FakeDownloader([claimed(), claimed()])
    bad = {**OUTPUT, "candidates": [{"aweme_id": "1", "score": float("nan")}]}
    outputs = [bad, OUTPUT]
    w = make(fake, lambda p: outputs.pop(0))
    assert w.step() is True
    assert w.step() is True
    posted = fake.posted()
    assert posted[0]["claim"] == CLAIM and "not finite" in posted[0]["error"]
    assert posted[1] == {"claim": CLAIM, **OUTPUT}


def test_a_failure_while_delivering_does_not_kill_the_loop():
    fake = FakeDownloader([claimed(), claimed()], results=[RuntimeError("boom"), 200])
    w = make(fake, lambda p: OUTPUT)
    assert w.step() is True
    assert w.step() is True
    assert len(fake.posted()) == 2


def test_a_blank_reason_becomes_the_error_type():
    assert worker.describe(SearchError("   ")) == "SearchError"


def test_a_lost_claim_is_dropped_without_another_post():
    fake = FakeDownloader([claimed()], results=[409])
    make(fake, lambda p: OUTPUT).step()
    assert len(fake.posted()) == 1


def test_a_downloader_outage_on_the_result_is_retried():
    fake = FakeDownloader([claimed()], results=[httpx.ConnectError("refused"), 503, 200])
    make(fake, lambda p: OUTPUT).step()
    assert fake.posted() == [{"claim": CLAIM, **OUTPUT}] * 3


def test_a_result_without_an_answer_is_not_sent_again():
    # The downloader may still be storing it: a second copy under the same claim would write and
    # then remove the same cover objects.
    fake = FakeDownloader([claimed()], results=[httpx.ReadTimeout("slow"), 200])
    assert make(fake, lambda p: OUTPUT).step() is True
    assert len(fake.posted()) == 1


def test_a_result_that_never_gets_through_does_not_kill_the_loop():
    fake = FakeDownloader([claimed()], results=[503] * 10)
    assert make(fake, lambda p: OUTPUT).step() is True
    assert len(fake.posted()) == worker.RESULT_ATTEMPTS


def test_a_failing_claim_does_not_kill_the_loop():
    fake = FakeDownloader([httpx.ConnectError("refused"), claimed()])
    w = make(fake, lambda p: OUTPUT)
    assert w.step() is False
    assert w.step() is True
    assert fake.posted() == [{"claim": CLAIM, **OUTPUT}]


def test_a_stop_during_a_request_finishes_it_and_claims_no_more():
    fake = FakeDownloader([claimed(), claimed()])
    stop = threading.Event()

    def run(product):
        stop.set()  # SIGTERM arrives while the matcher runs
        return OUTPUT

    make(fake, run, stop=stop, wait=lambda s: pytest.fail("must not sleep")).run_forever()
    assert fake.claim_calls() == 1
    assert fake.posted() == [{"claim": CLAIM, **OUTPUT}]


def test_signals_set_stop_once_then_fall_back_to_the_default():
    import signal

    stop = threading.Event()
    before = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    try:
        worker.install_signal_handlers(stop)
        handler = signal.getsignal(signal.SIGTERM)
        handler(signal.SIGTERM, None)
        assert stop.is_set()
        # A second signal is not swallowed: pm2's stop, or a second Ctrl-C, ends it now.
        assert signal.getsignal(signal.SIGTERM) is signal.SIG_DFL
        assert signal.getsignal(signal.SIGINT) is signal.default_int_handler
    finally:
        for s, h in before.items():
            signal.signal(s, h)


# The product image: the worker downloads it, so it checks the host itself.


def png_bytes():
    buf = io.BytesIO()
    Image.new("RGB", (8, 6), "white").save(buf, "PNG")
    return buf.getvalue()


@pytest.mark.parametrize(
    "url",
    [
        "https://cf.shopee.vn/file/abc",
        "https://down-vn.img.susercontent.com/file/abc",
    ],
)
def test_a_shopee_image_url_is_accepted(url):
    assert worker.is_shopee_image_url(url)


@pytest.mark.parametrize(
    "url",
    [
        "http://cf.shopee.vn/file/abc",  # not https
        "https://susercontent.com/file/abc",  # the bare domain is not an image host
        "https://evilsusercontent.com/file/abc",
        "https://cf.shopee.vn.evil.com/file/abc",
        "https://169.254.169.254/latest/meta-data/",
        "https://user:pw@cf.shopee.vn/file/abc",
        "https://user@cf.shopee.vn/file/abc",
        "https://cf.shopee.vn:8443/file/abc",
        "file:///etc/passwd",
        "",
    ],
)
def test_anything_else_is_refused(url):
    assert not worker.is_shopee_image_url(url)


def image_client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_the_product_image_is_read_from_shopee():
    with image_client(
        lambda r: httpx.Response(200, content=png_bytes(), headers={"content-type": "image/png"})
    ) as http:
        image = worker.fetch_product_image(PRODUCT["image_url"], http)
    assert image.size == (8, 6) and image.mode == "RGB"


def test_a_non_shopee_image_is_never_requested():
    asked = []
    with (
        image_client(lambda r: asked.append(r) or httpx.Response(200)) as http,
        pytest.raises(worker.ProductImageError, match="not a Shopee image URL"),
    ):
        worker.fetch_product_image("https://example.com/a.jpg", http)
    assert asked == []


def test_a_redirect_is_not_followed():
    asked = []

    def handler(r):
        asked.append(r)
        return httpx.Response(302, headers={"location": "http://169.254.169.254/"})

    with (
        image_client(handler) as http,
        pytest.raises(worker.ProductImageError, match="HTTP 302"),
    ):
        worker.fetch_product_image(PRODUCT["image_url"], http)
    assert len(asked) == 1


def test_a_non_image_answer_is_refused():
    with (
        image_client(
            lambda r: httpx.Response(200, content=b"<html>", headers={"content-type": "text/html"})
        ) as http,
        pytest.raises(worker.ProductImageError, match="not an image"),
    ):
        worker.fetch_product_image(PRODUCT["image_url"], http)


def test_an_oversized_image_is_refused():
    big = b"\0" * (worker.MAX_IMAGE_BYTES + 1)
    with (
        image_client(
            lambda r: httpx.Response(200, content=big, headers={"content-type": "image/jpeg"})
        ) as http,
        pytest.raises(worker.ProductImageError, match="larger than"),
    ):
        worker.fetch_product_image(PRODUCT["image_url"], http)


def test_a_bad_product_image_url_is_posted_as_an_error(monkeypatch):
    """End to end through the real runner: the host check happens before any download."""
    fake = FakeDownloader([claimed({**PRODUCT, "image_url": "https://example.com/a.jpg"})])
    images = []
    with image_client(lambda r: images.append(r) or httpx.Response(200)) as http:
        runner = worker.MatchRunner(
            settings=None,
            http=http,
            deps=lambda: pytest.fail("no search before the image is checked"),
        )
        make(fake, runner).step()
    assert images == []
    assert fake.posted() == [
        {"claim": CLAIM, "error": "the product image is not a Shopee image URL"}
    ]


def test_the_runner_passes_the_product_and_image_to_the_matcher(monkeypatch):
    got = {}

    def fake_match(product, image, deps, options):
        got.update(product=product, size=image.size, deps=deps, options=options)
        return OUTPUT

    monkeypatch.setattr(worker, "match_product", fake_match)
    sentinel = object()
    with image_client(
        lambda r: httpx.Response(200, content=png_bytes(), headers={"content-type": "image/png"})
    ) as http:
        runner = worker.MatchRunner(settings=None, http=http, deps=lambda: sentinel)
        assert runner(PRODUCT) == OUTPUT
    assert got["product"].name == PRODUCT["name"]
    assert got["product"].category == "Mẹ & Bé" and got["product"].price == 599000
    assert got["size"] == (8, 6) and got["deps"] is sentinel


def test_a_product_without_category_or_price_still_runs(monkeypatch):
    monkeypatch.setattr(worker, "match_product", lambda product, image, deps, o: product)
    with image_client(
        lambda r: httpx.Response(200, content=png_bytes(), headers={"content-type": "image/png"})
    ) as http:
        runner = worker.MatchRunner(settings=None, http=http, deps=lambda: None)
        product = runner({**PRODUCT, "category": None, "price": None})
    assert product.category == "" and product.price is None


# Models load once, at start.


def test_load_models_loads_both(monkeypatch):
    loads = []
    monkeypatch.setattr(worker, "siglip_embed", lambda images: loads.append("siglip"))
    monkeypatch.setattr(worker, "owlv2_detect", lambda image, q: loads.append("owlv2"))
    worker.load_models()
    assert sorted(loads) == ["owlv2", "siglip"]


def test_main_loads_the_models_once_before_polling_with_compose_settings(monkeypatch, tmp_path):
    events = []
    built = {}
    real_lock = worker.single_instance
    monkeypatch.setattr(worker, "single_instance", lambda: real_lock(tmp_path / "lock"))
    monkeypatch.setattr(worker, "read_compose", lambda: COMPOSE)
    monkeypatch.setattr(worker, "install_signal_handlers", lambda stop: None)
    monkeypatch.setattr(worker, "load_models", lambda: events.append("load"))

    def run_forever(self):
        events.append("poll")
        built.update(
            settings=self.run.settings,
            base=str(self.api.client.base_url),
            key=self.api.headers["X-Api-Key"],
        )

    monkeypatch.setattr(worker.Worker, "run_forever", run_forever)
    for name in ("OPENROUTER_API_KEY", "LOCALIZER_MODEL", "REDIS_URL"):
        monkeypatch.delenv(name, raising=False)
    assert worker.main() == 0
    assert events == ["load", "poll"]
    settings = built["settings"]
    assert built["base"] == "http://127.0.0.1:3300" and built["key"] == API_KEY
    assert settings.redis_url.get_secret_value() == "redis://reup:pw@127.0.0.1:6380/0"
    assert settings.openrouter_api_key.get_secret_value() == "sk-or-test"
    assert settings.localizer_model == "openai/gpt-x"
    assert API_KEY not in repr(settings.model_dump())


def test_main_stops_at_start_when_compose_has_no_api_key(monkeypatch, tmp_path):
    config = json.loads(json.dumps(COMPOSE))
    del config["services"]["nest"]["environment"]["API_KEY"]
    real_lock = worker.single_instance
    monkeypatch.setattr(worker, "single_instance", lambda: real_lock(tmp_path / "lock"))
    monkeypatch.setattr(worker, "read_compose", lambda: config)
    monkeypatch.setattr(worker, "load_models", lambda: pytest.fail("no model load without a key"))
    assert worker.main() == 1


# Settings come from `docker compose config`, as for the other host workers.

COMPOSE = {
    "services": {
        "nest": {
            "environment": {
                "API_KEY": API_KEY,
                "REDIS_URL": "redis://reup:pw@redis:6379/0",
                "PORT": "3000",
            },
            "ports": [{"target": 3000, "published": "3300", "host_ip": "127.0.0.1"}],
        },
        "redis": {"ports": [{"target": 6379, "published": "6380"}]},
        "worker-agents": {
            "environment": {
                "OPENROUTER_BASE_URL": "https://openrouter.ai/api/v1",
                "OPENROUTER_API_KEY": "sk-or-test",
                "LOCALIZER_MODEL": "openai/gpt-x",
                "LOCALIZER_REASONING": "off",
                "LOC_DATABASE_URL": "postgresql://x",  # not the worker's business
            }
        },
    }
}


def test_the_environment_comes_from_compose_with_host_addresses():
    env = worker.compose_env(COMPOSE)
    assert env == {
        "DOWNLOADER_URL": "http://127.0.0.1:3300",
        "API_KEY": API_KEY,
        "REDIS_URL": "redis://reup:pw@127.0.0.1:6380/0",
        "OPENROUTER_BASE_URL": "https://openrouter.ai/api/v1",
        "OPENROUTER_API_KEY": "sk-or-test",
        "LOCALIZER_MODEL": "openai/gpt-x",
        "LOCALIZER_REASONING": "off",
    }


def test_a_compose_without_the_downloader_is_an_error():
    with pytest.raises(worker.ConfigError, match="nest"):
        worker.compose_env({"services": {}})


def test_unset_compose_values_are_left_out():
    config = json.loads(json.dumps(COMPOSE))
    config["services"]["worker-agents"]["environment"]["LOCALIZER_MODEL"] = ""
    del config["services"]["redis"]
    env = worker.compose_env(config)
    assert "LOCALIZER_MODEL" not in env
    assert env["REDIS_URL"] == "redis://reup:pw@127.0.0.1:6379/0"


# One instance.


def test_the_lock_is_at_a_fixed_path_not_under_tmpdir():
    # A launchd-started pm2 and a shell have different $TMPDIR; both must see the same lock.
    import tempfile

    assert worker.LOCK_PATH.is_relative_to(worker.REPO_ROOT)
    assert not worker.LOCK_PATH.is_relative_to(tempfile.gettempdir())


def test_a_second_instance_cannot_take_the_lock(tmp_path):
    path = tmp_path / "worker.lock"
    first = worker.single_instance(path)
    try:
        with pytest.raises(worker.ConfigError, match="already running"):
            worker.single_instance(path)
    finally:
        first.close()
    worker.single_instance(path).close()  # free again once the first is gone
