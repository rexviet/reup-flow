"""Douyin video search through cv-cat/Douyin_Spider (`search_video_work`, signed with a_bogus).

The library is not a package: it is imported from its checkout, with that directory on
`sys.path` and as the working directory while it runs (it reads files relative to its root).
"""

import contextlib
import os
import sys
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

COOKIE_KEY = "douyin:cookie:current"
LOGGED_IN_KEY = "sessionid"
# Sent as `verifyFp`; a search without it is refused.
FINGERPRINT_KEY = "s_v_web_id"
PAGE_SIZE = 16
# Search is Douyin's most watched endpoint: never burst pages.
PAGE_PAUSE_SECONDS = 2.0
# `sort_type` of the video search (douyin_api.py `search_video_work`): 0 综合排序 (relevance),
# 1 最多点赞 (most liked), 2 最新发布.
RELEVANCE = "0"
MOST_LIKED = "1"
# Photo posts (a slideshow, `aweme_type` 68) carry a `video` with duration 0.
PHOTO_POST_TYPE = 68


class CookieError(RuntimeError):
    pass


class SearchError(RuntimeError):
    pass


@dataclass(frozen=True)
class Video:
    aweme_id: str
    url: str
    cover_url: str
    desc: str
    duration_s: float
    likes: int | None
    author: str
    query: str

    def as_dict(self) -> dict:
        return asdict(self)


def cookie_values(cookie: str) -> dict[str, str]:
    pairs = (part.split("=", 1) for part in cookie.split(";") if "=" in part)
    return {name.strip(): value.strip() for name, value in pairs}


def check_cookie(cookie: str) -> None:
    """Refuses a cookie that cannot search, before Douyin sees it. Names the missing field,
    never a value."""
    values = cookie_values(cookie)
    for key, why in ((LOGGED_IN_KEY, "signed in"), (FINGERPRINT_KEY, "the search fingerprint")):
        if not values.get(key):
            raise CookieError(
                f"Douyin cookie has no {key} ({why}); refresh it from a douyin.com tab"
            )


def cookie_from_redis(redis: Any) -> str:
    """The cookie the parser uses, from `douyin:cookie:current`."""
    value = redis.get(COOKIE_KEY)
    if not value:
        raise CookieError(f"no Douyin cookie in Redis key {COOKIE_KEY}")
    return value.decode() if isinstance(value, bytes) else str(value)


def _is_video(info: dict) -> bool:
    video = info.get("video") or {}
    if not video or info.get("images") or info.get("aweme_type") == PHOTO_POST_TYPE:
        return False
    return bool(video.get("duration"))


def parse_page(res: dict, query: str) -> list[Video]:
    """The videos on one search response, in order; photo posts and items without a video are
    dropped."""
    out = []
    for item in res.get("data") or []:
        info = item.get("aweme_info") or {}
        if not info.get("aweme_id") or not _is_video(info):
            continue
        video = info["video"]
        covers = (video.get("cover") or {}).get("url_list") or [""]
        out.append(
            Video(
                aweme_id=str(info["aweme_id"]),
                url=f"https://www.douyin.com/video/{info['aweme_id']}",
                cover_url=covers[0],
                desc=(info.get("desc") or "").replace("\n", " "),
                duration_s=round(video["duration"] / 1000, 1),
                likes=(info.get("statistics") or {}).get("digg_count"),
                author=(info.get("author") or {}).get("nickname", ""),
                query=query,
            )
        )
    return out


def dedupe(videos: list[Video]) -> list[Video]:
    seen: set[str] = set()
    out = []
    for v in videos:
        if v.aweme_id not in seen:
            seen.add(v.aweme_id)
            out.append(v)
    return out


def search_page(api_module: Any, auth: Any, *call_args: Any) -> tuple[str, list, dict]:
    """One page of `search_video_work`, tolerating its page-2 KeyError.

    The library reads `guide_search_words` unconditionally, but Douyin sends it on the first page
    only, so every later page raises KeyError after a good response. The raw response is kept
    (by wrapping the module's `requests.get`) and the same return value rebuilt from it.
    """
    real_get, seen = api_module.requests.get, {}

    def capture(*a: Any, **k: Any) -> Any:
        seen["resp"] = real_get(*a, **k)
        return seen["resp"]

    api_module.requests.get = capture
    try:
        return api_module.DouyinAPI.search_video_work(auth, *call_args)
    except KeyError as exc:
        if exc.args != ("guide_search_words",) or "resp" not in seen:
            raise
        resp = seen["resp"]
        return resp.headers.get("X-Tt-Logid", ""), [], resp.json()
    finally:
        api_module.requests.get = real_get


class DouyinSearcher:
    def __init__(
        self,
        api: Any,
        auth: Any,
        *,
        sleep: Callable[[float], None] = time.sleep,
        workdir: Path | None = None,
    ) -> None:
        self.api, self.auth, self._sleep, self._workdir = api, auth, sleep, workdir
        self._requested = False
        # Whether any page has come back: until then a refusal is an error, after it the search
        # ends with what was found.
        self._answered = False
        # Set when Douyin refuses or blocks after answering: no further request is sent, since
        # each one would only deepen its risk control.
        self._stopped = False

    def search(
        self, query: str, per_query: int = 32, duration: str = "", sort_type: str = RELEVANCE
    ) -> list[Video]:
        """Up to `per_query` videos for one query in `sort_type` order, page by page. Until Douyin has answered once, a
        refusal or a block is a `SearchError` that says why; after that it ends the search with
        what was found, and later searches come back empty without a request."""
        videos: list[Video] = []
        if self._stopped:
            return videos
        offset, search_id, page = 0, "", 0
        while len(videos) < per_query:
            page += 1
            # Every request after this searcher's first waits, across pages and queries.
            if self._requested:
                self._sleep(PAGE_PAUSE_SECONDS)
            self._requested = True
            try:
                with _in_dir(self._workdir):
                    search_id, _, res = search_page(
                        self.api,
                        self.auth,
                        query,
                        str(offset),
                        str(PAGE_SIZE),
                        sort_type,
                        "0",
                        duration,
                        "0",
                        search_id,
                    )
            except Exception as exc:  # noqa: BLE001 - the library's text may carry a signed URL
                if not self._answered:
                    raise SearchError(_blocked_reason(exc)) from None
                self._stopped = True
                break
            status = res.get("status_code")
            if status not in (0, None):
                if not self._answered:
                    msg = res.get("status_msg") or ""
                    raise SearchError(
                        f"Douyin refused the search: status_code={status} {msg}".strip()
                    )
                self._stopped = True
                break
            self._answered = True
            items = res.get("data") or []
            if not items:
                break
            videos.extend(parse_page(res, query))
            if res.get("has_more") != 1:
                break
            offset += PAGE_SIZE
        return videos[:per_query]


def _blocked_reason(exc: Exception) -> str:
    """A fixed text per failure kind; the library's own message is not passed on."""
    if isinstance(exc, RuntimeError) and "人机验证" in str(exc):
        return (
            "Douyin asked for a captcha (risk control): solve it in a signed-in douyin.com tab "
            "or refresh the cookie, and search less often"
        )
    return f"Douyin search failed: {type(exc).__name__}"


_dir_lock = threading.Lock()


@contextlib.contextmanager
def _in_dir(path: Path | None) -> Iterator[None]:
    if path is None:
        yield
        return
    with _dir_lock:
        before = os.getcwd()
        os.chdir(path)
        try:
            yield
        finally:
            os.chdir(before)


def open_searcher(spider_dir: Path, cookie: str) -> DouyinSearcher:
    """Imports Douyin_Spider from its checkout and signs in with the cookie (checked first)."""
    check_cookie(cookie)
    spider_dir = Path(spider_dir).resolve()
    if not (spider_dir / "dy_apis").is_dir():
        raise SearchError(
            f"Douyin_Spider checkout not found at {spider_dir} (set DOUYIN_SPIDER_DIR)"
        )
    if str(spider_dir) not in sys.path:
        # Appended: its top-level `utils` and `builder` must not shadow another package's.
        sys.path.append(str(spider_dir))
    with _in_dir(spider_dir):
        # Order matters: builder.auth and dy_apis.douyin_api import each other, and only this
        # order resolves (the order the library's main.py uses).
        import dy_apis.douyin_api as api_module
        from builder.auth import DouyinAuth

        auth = DouyinAuth.open(cookie, login_type="cookie", bootstrap_creator=False)
    return DouyinSearcher(api_module, auth, workdir=spider_dir)
