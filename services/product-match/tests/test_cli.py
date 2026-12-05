"""The CLI contract the host worker relies on: JSON on stdout and exit 0, or exit 1 with the
reason as the last stderr line. Models, Douyin and Redis are replaced at the CLI's seams."""

import json

import pytest
import torch
from PIL import Image

from product_match import cli
from product_match.douyin_search import SearchError, parse_page

from .support import load_json

OVERRIDES = [
    "--queries",
    "米家 夜灯",
    "--brand-tokens",
    "米家",
    "--model-tokens",
    "夜灯3",
    "--category-en",
    "a night light",
]


@pytest.fixture
def product_file(tmp_path):
    path = tmp_path / "product.jpg"
    Image.new("RGB", (40, 30), "white").save(path)
    return str(path)


@pytest.fixture
def seams(monkeypatch):
    """Fakes for the cookie, Douyin, the detector, the embedder and the cover download; returns
    a dict whose `search` entry a test may replace."""
    state = {}

    def search(query, per_query, duration, sort_type):
        print("library noise on stdout")
        state.setdefault("calls", []).append((per_query, sort_type))
        return state.get("search", lambda q: parse_page(load_json("xiaomi-page1.json"), q))(query)

    class Searcher:
        pass

    searcher = Searcher()
    searcher.search = search
    monkeypatch.setattr(cli, "_cookie", lambda settings: "sessionid=x; s_v_web_id=y")
    monkeypatch.setattr(cli, "open_searcher", lambda spider_dir, cookie: searcher)
    monkeypatch.setattr(cli, "owlv2_detect", lambda image, q: ([[0, 0, 20, 20]], [0.5]))
    monkeypatch.setattr(cli, "siglip_embed", lambda images: torch.ones(len(images), 4))
    monkeypatch.setattr(cli, "_fetcher", lambda http: lambda url: Image.new("RGB", (4, 4)))
    monkeypatch.delenv("OPENROUTER_BASE_URL", raising=False)
    return state


def run(capsys, argv):
    code = cli.main(argv)
    out, err = capsys.readouterr()
    return code, out, err


def test_success_prints_only_the_json_on_stdout(seams, product_file, capsys):
    code, out, err = run(
        capsys, ["--name", "Night Light 3", "--image-url", product_file, *OVERRIDES]
    )
    assert code == 0
    result = json.loads(out)
    assert len(result["candidates"]) == 16
    assert result["candidates"][0]["text_tier"] == 2
    assert "library noise" in err


def test_liked_per_query_sets_the_most_liked_pass(seams, product_file, capsys):
    argv = ["--name", "x", "--image-url", product_file, *OVERRIDES]
    assert run(capsys, [*argv, "--liked-per-query", "8"])[0] == 0
    assert (8, "1") in seams["calls"]
    seams["calls"].clear()
    assert run(capsys, [*argv, "--liked-per-query", "0"])[0] == 0
    assert {sort for _, sort in seams["calls"]} == {"0"}


def test_a_search_error_is_one_line_with_the_reason(seams, product_file, capsys):
    def blocked(query):
        raise SearchError("Douyin asked for a captcha (risk control)")

    seams["search"] = blocked
    code, out, err = run(capsys, ["--name", "x", "--image-url", product_file, *OVERRIDES])
    assert code == 1
    assert out == ""
    assert (
        err.strip().splitlines()[-1] == "product-match: Douyin asked for a captcha (risk control)"
    )


def test_an_unexpected_error_names_its_type_and_place_but_not_its_text(seams, product_file, capsys):
    def broken(query):
        raise ValueError("SECRET-IN-MESSAGE")

    seams["search"] = broken
    code, _, err = run(capsys, ["--name", "x", "--image-url", product_file, *OVERRIDES])
    last = err.strip().splitlines()[-1]
    assert code == 1
    assert last.startswith("product-match: unexpected ValueError at ")
    assert "test_cli.py:" in last
    assert "SECRET-IN-MESSAGE" not in err


def test_bad_settings_are_one_line_naming_the_setting(seams, product_file, capsys, monkeypatch):
    monkeypatch.setenv("OPENROUTER_BASE_URL", "http://u:p@openrouter.ai/v1")
    code, _, err = run(capsys, ["--name", "x", "--image-url", product_file, *OVERRIDES])
    assert code == 1
    assert err.strip().splitlines() == ["product-match: invalid settings: openrouter_base_url"]


def test_an_unreadable_product_image_is_one_line(seams, tmp_path, capsys):
    bogus = tmp_path / "not-an-image.jpg"
    bogus.write_bytes(b"nope")
    code, _, err = run(capsys, ["--name", "x", "--image-url", str(bogus), *OVERRIDES])
    assert code == 1
    assert (
        err.strip().splitlines()[-1].startswith("product-match: could not read the product image")
    )


@pytest.mark.parametrize("flag", ["--queries", "--category-en"])
def test_empty_queries_or_detector_query_are_refused(seams, product_file, flag):
    argv = ["--name", "x", "--image-url", product_file, *OVERRIDES]
    argv[argv.index(flag) + 1] = " "
    with pytest.raises(SystemExit) as exc:
        cli.main(argv)
    assert exc.value.code == 2
