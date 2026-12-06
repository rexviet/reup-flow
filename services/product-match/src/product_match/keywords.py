"""Chinese Douyin search queries and caption tokens for a Shopee product, from the Localizer's
LLM (one chat completion through OpenRouter)."""

import re

import httpx
from pydantic import BaseModel, Field, ValidationError, field_validator

from product_match.config import Settings

TIMEOUT_SECONDS = 120.0
# The answer is a short JSON object; the cap stops a runaway answer.
MAX_TOKENS = 800
ATTEMPTS = 2

SYSTEM = (
    "You turn a product sold on Shopee Vietnam into search terms for finding videos of the same "
    "product on Douyin. Reply with one JSON object only, no prose."
)
INSTRUCTIONS = """\
Product name: {name}
Category: {category}
Price (VND): {price}

Reply with this JSON object:
{{
  "brand_zh": "the brand Chinese sellers put on this product line on Douyin, in Chinese; when the line is sold under a sub-brand, the sub-brand",
  "category_zh": "the product type in short Chinese, as a Douyin search would say it",
  "category_en": "the product type as a short English noun phrase for an object detector, starting with 'a', e.g. 'a rice cooker'",
  "brand_tokens": ["every way a Douyin caption may name the brand: the parent brand and the sub-brand, Chinese and Latin"],
  "model_tokens": ["every way a caption may name this exact model: Chinese and Latin, with and without spaces; [] if the product name has no model name or number"],
  "queries": ["2 or 3 Douyin search queries"]
}}
Rules:
- Each query is in Chinese: brand_zh, a space, then the Chinese product type, optionally ending with
  the model name or number, e.g. "美的 空气炸锅" or "苏泊尔 电饭煲 SF40". Vary the brand (sub-brand or
  parent brand) or the product type between queries.
- Never a query in Latin letters only, and never a model code on its own: both return unrelated videos.
- A model token names the model, never the brand alone or a bare number. Give each model token
  without the brand in front, in its shortest form that still names the model ("SF40", "空气炸锅5"),
  in Chinese and in Latin letters."""

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$")
_CJK = re.compile(r"[\u4e00-\u9fff]")


class KeywordError(RuntimeError):
    pass


class ProductInfo(BaseModel):
    name: str
    category: str = ""
    price: float | None = None


class KeywordPlan(BaseModel):
    brand_zh: str = Field(min_length=1)
    category_zh: str = Field(min_length=1)
    category_en: str = Field(min_length=3)
    brand_tokens: list[str] = Field(min_length=1)
    model_tokens: list[str]
    queries: list[str] = Field(min_length=2, max_length=3)

    @field_validator("queries")
    @classmethod
    def _queries_are_chinese(cls, queries: list[str]) -> list[str]:
        # A Latin-only query (`Xiaomi Night Light 3` in a real run) returns unrelated videos.
        if not all(_CJK.search(q) for q in queries):
            raise ValueError("every query must contain Chinese")
        return queries


def _model_name(settings: Settings) -> str:
    if not settings.localizer_model:
        raise KeywordError("LOCALIZER_MODEL is not set")
    if settings.openrouter_api_key is None:
        raise KeywordError("OPENROUTER_API_KEY is not set")
    # The env value may carry pydantic-ai's `openai:` prefix, as the Localizer accepts.
    return settings.localizer_model.removeprefix("openai:")


def _body(product: ProductInfo, settings: Settings, model: str) -> dict:
    prompt = INSTRUCTIONS.format(
        name=product.name,
        category=product.category or "unknown",
        price=f"{product.price:,.0f}" if product.price is not None else "unknown",
    )
    body = {
        "model": model,
        "max_tokens": MAX_TOKENS,
        "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}],
    }
    if settings.localizer_reasoning == "off":
        body["reasoning"] = {"enabled": False}
    return body


def _parse(response: httpx.Response) -> KeywordPlan:
    content = response.json()["choices"][0]["message"]["content"]
    return KeywordPlan.model_validate_json(_FENCE.sub("", content.strip()))


def generate_keywords(
    product: ProductInfo, settings: Settings, http: httpx.Client | None = None
) -> KeywordPlan:
    """Asks once more when the reply breaks the schema; a second bad reply, or any HTTP error,
    raises `KeywordError` (which names the status, never the key or the reply)."""
    model = _model_name(settings)
    url = settings.openrouter_base_url.rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {settings.openrouter_api_key.get_secret_value()}"}
    body = _body(product, settings, model)
    client = http or httpx.Client(timeout=httpx.Timeout(TIMEOUT_SECONDS, connect=5))
    try:
        for _ in range(ATTEMPTS):
            try:
                response = client.post(url, json=body, headers=headers)
            except httpx.HTTPError as exc:
                raise KeywordError(f"LLM request failed: {type(exc).__name__}") from None
            if response.status_code != 200:
                raise KeywordError(f"LLM request failed: HTTP {response.status_code}")
            try:
                return _parse(response)
            except (KeyError, IndexError, TypeError, AttributeError, ValueError, ValidationError):
                continue
        raise KeywordError(f"LLM reply did not match the keyword schema after {ATTEMPTS} attempts")
    finally:
        if http is None:
            client.close()
