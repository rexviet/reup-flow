import json

import httpx
import pytest

from product_match.config import Settings
from product_match.keywords import KeywordError, ProductInfo, generate_keywords

from .support import load_json

KEY = "sk-or-test-SECRETKEY"
PRODUCT = ProductInfo(name="Đèn ngủ Xiaomi Night Light 3", category="Đèn ngủ", price=350000)
# A real OpenRouter reply to this package's prompt for the product above (LOCALIZER_MODEL,
# reasoning off), with the provider's ids removed.
REAL_REPLY = load_json("llm-keywords-response.json")


def settings(**overrides) -> Settings:
    values = {
        "openrouter_base_url": "https://openrouter.test/api/v1",
        "openrouter_api_key": KEY,
        "localizer_model": "openai:vendor/some-model",
        "localizer_reasoning": "off",
    }
    values.update(overrides)
    return Settings(**values)


def reply_with(content: str) -> dict:
    body = json.loads(json.dumps(REAL_REPLY))
    body["choices"][0]["message"]["content"] = content
    return body


def client(*bodies, status=200):
    requests = []
    queue = list(bodies)

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(status, json=queue.pop(0) if queue else {})

    c = httpx.Client(transport=httpx.MockTransport(handle))
    c.requests = requests
    return c


def test_parses_the_real_reply_into_queries_tokens_and_the_detector_query():
    plan = generate_keywords(PRODUCT, settings(), http=client(REAL_REPLY))
    assert 1 <= len(plan.queries) <= 3
    assert plan.brand_zh
    assert plan.category_zh
    assert plan.category_en.lower().startswith(("a ", "an "))
    assert any("米家" in t or "小米" in t for t in plan.brand_tokens)
    assert any("夜灯3" in t.replace(" ", "") for t in plan.model_tokens)


def test_request_goes_to_the_localizer_provider_without_reasoning():
    http = client(REAL_REPLY)
    generate_keywords(PRODUCT, settings(), http=http)
    (request,) = http.requests
    assert str(request.url) == "https://openrouter.test/api/v1/chat/completions"
    assert request.headers["authorization"] == f"Bearer {KEY}"
    body = json.loads(request.content)
    assert body["model"] == "vendor/some-model"
    assert body["reasoning"] == {"enabled": False}
    assert "Night Light 3" in body["messages"][-1]["content"]


def test_reasoning_default_sends_the_plain_request():
    http = client(REAL_REPLY)
    generate_keywords(PRODUCT, settings(localizer_reasoning="default"), http=http)
    assert "reasoning" not in json.loads(http.requests[0].content)


def test_a_reply_that_breaks_the_schema_is_asked_again_once():
    bad = reply_with('{"queries": []}')
    http = client(bad, REAL_REPLY)
    plan = generate_keywords(PRODUCT, settings(), http=http)
    assert len(http.requests) == 2
    assert plan.queries


def test_a_fenced_json_reply_is_accepted():
    content = REAL_REPLY["choices"][0]["message"]["content"]
    http = client(reply_with(f"```json\n{content}\n```"))
    assert generate_keywords(PRODUCT, settings(), http=http).queries


def test_two_bad_replies_are_an_error():
    http = client(reply_with("not json"), reply_with('{"brand_zh": 1}'))
    with pytest.raises(KeywordError, match="schema"):
        generate_keywords(PRODUCT, settings(), http=http)
    assert len(http.requests) == 2


def test_model_tokens_may_be_empty():
    content = json.loads(REAL_REPLY["choices"][0]["message"]["content"])
    content["model_tokens"] = []
    http = client(reply_with(json.dumps(content, ensure_ascii=False)))
    assert generate_keywords(PRODUCT, settings(), http=http).model_tokens == []


def test_an_http_error_names_the_status_and_never_the_key():
    http = client({"error": {"message": "bad key"}}, status=401)
    with pytest.raises(KeywordError) as err:
        generate_keywords(PRODUCT, settings(), http=http)
    assert "401" in str(err.value)
    assert KEY not in str(err.value)


@pytest.mark.parametrize("missing", ["openrouter_api_key", "localizer_model"])
def test_missing_provider_settings_are_an_error_before_any_request(missing):
    http = client(REAL_REPLY)
    with pytest.raises(KeywordError, match=missing.upper()):
        generate_keywords(PRODUCT, settings(**{missing: None}), http=http)
    assert http.requests == []


def test_settings_never_print_the_key():
    assert KEY not in repr(settings())


@pytest.mark.parametrize("url", ["http://openrouter.ai/api/v1", "https://u:p@openrouter.ai/v1"])
def test_the_key_is_never_sent_in_the_clear_or_to_a_url_with_a_login(url):
    with pytest.raises(ValueError, match="OPENROUTER_BASE_URL"):
        settings(openrouter_base_url=url)


def test_a_query_without_chinese_breaks_the_schema_and_is_asked_again():
    # A real run's third query was `Xiaomi Night Light 3`: Douyin answered with phone and
    # stock-report videos.
    content = json.loads(REAL_REPLY["choices"][0]["message"]["content"])
    content["queries"] = ["小米夜灯3", "Xiaomi Night Light 3"]
    bad = reply_with(json.dumps(content, ensure_ascii=False))
    http = client(bad, REAL_REPLY)
    plan = generate_keywords(PRODUCT, settings(), http=http)
    assert len(http.requests) == 2
    assert all(any("一" <= ch <= "鿿" for ch in q) for q in plan.queries)


def test_one_query_breaks_the_schema_two_are_needed():
    content = json.loads(REAL_REPLY["choices"][0]["message"]["content"])
    content["queries"] = content["queries"][:1]
    http = client(reply_with(json.dumps(content, ensure_ascii=False)), REAL_REPLY)
    generate_keywords(PRODUCT, settings(), http=http)
    assert len(http.requests) == 2
