import types

import pytest

from product_match.douyin_search import (
    COOKIE_KEY,
    MOST_LIKED,
    RELEVANCE,
    CookieError,
    DouyinSearcher,
    SearchError,
    check_cookie,
    cookie_from_redis,
    dedupe,
    parse_page,
    search_page,
)

from .support import load_json

GOOD_COOKIE = "ttwid=x; s_v_web_id=verify_abc; sessionid=SECRETSESSION; odin_tt=y"


def test_parse_page_reads_the_fields_from_a_real_response():
    videos = parse_page(load_json("xiaomi-page1.json"), "米家 感应夜灯3")
    assert len(videos) == 16
    second = videos[1]
    assert second.aweme_id == "7683515314017583482"
    assert second.url == "https://www.douyin.com/video/7683515314017583482"
    assert second.cover_url.startswith("https://")
    assert second.desc.startswith("米家夜灯3先别急着贴")
    assert second.duration_s > 0
    assert isinstance(second.likes, int)
    assert second.author
    assert second.query == "米家 感应夜灯3"


def test_parse_page_drops_photo_posts():
    # Page 2 of the real Xiaomi search holds 5 photo posts (aweme_type 68, `images`, a `video`
    # with duration 0), all of them Douyin how-to padding.
    page = load_json("xiaomi-page2.json")
    videos = parse_page(page, "q")
    assert len(page["data"]) == 16
    assert len(videos) == 11
    assert "7627923657642116595" not in {v.aweme_id for v in videos}


def test_parse_page_drops_items_without_aweme_info_or_video():
    page = {"data": [{"type": 1}, {"aweme_info": {"aweme_id": "1", "desc": "x"}}]}
    assert parse_page(page, "q") == []


def test_dedupe_keeps_the_first_occurrence_across_queries():
    first = parse_page(load_json("xiaomi-page1.json"), "q1")
    again = parse_page(load_json("xiaomi-page1.json"), "q2")
    merged = dedupe(first + again)
    assert len(merged) == 16
    assert {v.query for v in merged} == {"q1"}


@pytest.mark.parametrize(
    "cookie, missing",
    [
        ("ttwid=x; s_v_web_id=verify_abc", "sessionid"),
        ("ttwid=x; sessionid=SECRETSESSION", "s_v_web_id"),
        ("", "sessionid"),
    ],
)
def test_check_cookie_refuses_a_cookie_without_the_needed_fields(cookie, missing):
    with pytest.raises(CookieError) as err:
        check_cookie(cookie)
    assert missing in str(err.value)
    assert "SECRETSESSION" not in str(err.value)


def test_check_cookie_accepts_a_signed_in_cookie():
    check_cookie(GOOD_COOKIE)


class FakeRedis:
    def __init__(self, value):
        self.value, self.keys = value, []

    def get(self, key):
        self.keys.append(key)
        return self.value


def test_cookie_comes_from_the_parser_redis_key():
    redis = FakeRedis(GOOD_COOKIE.encode())
    assert cookie_from_redis(redis) == GOOD_COOKIE
    assert redis.keys == [COOKIE_KEY] == ["douyin:cookie:current"]


def test_missing_cookie_in_redis_is_a_clear_error():
    with pytest.raises(CookieError, match="douyin:cookie:current"):
        cookie_from_redis(FakeRedis(None))


class FakeResponse:
    def __init__(self, body):
        self.body = body
        self.headers = {"X-Tt-Logid": "log-1"}

    def json(self):
        return self.body


def fake_api(pages):
    """A stand-in for `dy_apis.douyin_api`: `search_video_work` fetches through the module's
    `requests.get`, like the library does, and raises the library's page-2 KeyError for any
    page whose body has no `guide_search_words`."""
    calls = []
    module = types.SimpleNamespace()
    module.requests = types.SimpleNamespace(get=lambda *a, **k: FakeResponse(pages[len(calls) - 1]))

    def search_video_work(auth, query, offset, count, *rest):
        calls.append({"query": query, "offset": offset, "count": count, "rest": rest})
        resp = module.requests.get("https://www.douyin.com/aweme/v1/web/search/item/")
        body = resp.json()
        return "search-id", body["guide_search_words"], body

    module.DouyinAPI = types.SimpleNamespace(search_video_work=search_video_work)
    module.calls = calls
    return module


def test_search_page_keeps_the_response_when_page_2_raises_keyerror():
    page2 = load_json("xiaomi-page2.json")
    api = fake_api([page2])
    real_get = api.requests.get
    search_id, guide, res = search_page(api, object(), "q", "16", "16", "0", "0", "", "0", "sid")
    assert res is page2
    assert guide == []
    assert search_id == "log-1"
    assert api.requests.get is real_get


def test_search_page_reraises_any_other_keyerror():
    api = fake_api([{}])

    def broken(*a, **k):
        raise KeyError("data")

    api.DouyinAPI.search_video_work = broken
    with pytest.raises(KeyError):
        search_page(api, object(), "q")


def searcher(pages, sleeps):
    return DouyinSearcher(api=fake_api(pages), auth=object(), sleep=sleeps.append)


def test_search_reads_pages_until_it_has_enough_and_pauses_between_pages():
    sleeps = []
    last = dict(load_json("xiaomi-page2.json"), has_more=0)
    s = searcher([load_json("deli-page1.json"), last], sleeps)
    videos = s.search("得力 桌面吸尘器", per_query=32, duration="0-1")
    assert len(videos) == 16 + 11
    assert sleeps == [2.0]
    assert [c["offset"] for c in s.api.calls] == ["0", "16"]
    assert s.api.calls[0]["rest"][2] == "0-1"


def test_search_sends_the_sort_and_defaults_to_relevance():
    page = dict(load_json("deli-page1.json"), has_more=0)
    s = searcher([page, page], [])
    s.search("q", per_query=16)
    s.search("q", per_query=16, sort_type=MOST_LIKED)
    # search_video_work(auth, query, offset, count, sort_type, publish_time, ...)
    assert [c["rest"][0] for c in s.api.calls] == [RELEVANCE, MOST_LIKED] == ["0", "1"]


def test_search_stops_at_per_query():
    sleeps = []
    s = searcher([load_json("deli-page1.json"), load_json("xiaomi-page2.json")], sleeps)
    assert len(s.search("q", per_query=10)) == 10
    assert len(s.api.calls) == 1
    assert sleeps == []


def test_search_stops_when_douyin_has_no_more():
    page = dict(load_json("deli-page1.json"), has_more=0)
    s = searcher([page], [])
    assert len(s.search("q", per_query=32)) == 16
    assert len(s.api.calls) == 1


def test_a_refused_first_page_is_an_error_with_douyin_status():
    s = searcher([{"status_code": 2483, "status_msg": "need login", "guide_search_words": []}], [])
    with pytest.raises(SearchError, match="2483"):
        s.search("q", per_query=16)


def test_a_failed_later_page_keeps_what_was_found():
    s = searcher([load_json("deli-page1.json"), {"status_code": 2154}], [])
    assert len(s.search("q", per_query=32)) == 16


def test_the_pause_also_separates_queries():
    sleeps = []
    one_page = dict(load_json("deli-page1.json"), has_more=0)
    s = searcher([one_page, one_page], sleeps)
    s.search("q1", per_query=32)
    s.search("q2", per_query=32)
    assert sleeps == [2.0]


def test_a_photo_post_is_dropped_even_when_its_music_gives_it_a_duration():
    page = load_json("xiaomi-page2.json")
    photo = next(i for i in page["data"] if i["aweme_info"]["aweme_type"] == 68)
    photo["aweme_info"]["video"]["duration"] = 15000
    del photo["aweme_info"]["images"]  # only the type says it is a photo post
    assert photo["aweme_info"]["aweme_id"] not in {v.aweme_id for v in parse_page(page, "q")}


def test_a_photo_post_is_dropped_by_its_images_without_a_type():
    page = load_json("xiaomi-page2.json")
    photo = next(i for i in page["data"] if i["aweme_info"]["aweme_type"] == 68)
    photo["aweme_info"].update(aweme_type=0, video={**photo["aweme_info"]["video"], "duration": 9})
    assert photo["aweme_info"]["aweme_id"] not in {v.aweme_id for v in parse_page(page, "q")}


def test_check_cookie_refuses_an_empty_value():
    with pytest.raises(CookieError, match="sessionid"):
        check_cookie("ttwid=x; s_v_web_id=verify_abc; sessionid=")


def raising_api(error_on_call: int, pages: list[dict]):
    """The library raises (e.g. its captcha RuntimeError) on the given call number."""
    api = fake_api(pages)
    inner = api.DouyinAPI.search_video_work

    def search_video_work(*args):
        if len(api.calls) + 1 == error_on_call:
            api.calls.append({})
            raise RuntimeError("触发人机验证 logid=abc")
        return inner(*args)

    api.DouyinAPI.search_video_work = search_video_work
    return api


def test_a_blocked_first_request_is_a_search_error_that_says_why():
    s = DouyinSearcher(api=raising_api(1, []), auth=object(), sleep=lambda _: None)
    with pytest.raises(SearchError, match="captcha"):
        s.search("q", per_query=32)


def test_a_block_after_results_keeps_them_for_this_and_later_queries():
    one_page = dict(load_json("deli-page1.json"), has_more=0)
    api = raising_api(2, [one_page])
    s = DouyinSearcher(api=api, auth=object(), sleep=lambda _: None)
    assert len(s.search("q1", per_query=32)) == 16
    assert s.search("q2", per_query=32) == []


def test_after_a_block_later_searches_send_no_request():
    # Douyin is applying risk control: every further request only deepens it.
    sleeps = []
    api = raising_api(2, [load_json("deli-page1.json")])
    s = DouyinSearcher(api=api, auth=object(), sleep=sleeps.append)
    assert len(s.search("q1", per_query=32)) == 16
    assert len(api.calls) == 2
    assert s.search("q2", per_query=32) == []
    assert s.search("q1", per_query=16, sort_type=MOST_LIKED) == []
    assert len(api.calls) == 2
    assert sleeps == [2.0]


def test_after_a_refused_later_page_later_searches_send_no_request():
    s = searcher([load_json("deli-page1.json"), {"status_code": 2154}], [])
    assert len(s.search("q1", per_query=32)) == 16
    assert s.search("q2", per_query=32) == []
    assert len(s.api.calls) == 2
