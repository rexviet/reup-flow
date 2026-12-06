"""`Muse2ApiProvider` against a double that answers and fails the way muse2api does."""

import asyncio
import base64
import io
import json
import time

import httpx
import pytest
from PIL import Image

from localization.outfit.muse2api import Muse2ApiProvider
from localization.outfit.providers import InputImage, RateLimited
from localization.providers.errors import (
    PermanentProviderError,
    TransientProviderError,
    UnusableAnswer,
)
from tests.outfit.muse2api_double import BASE_URL, HOST, KEY, Muse2ApiDouble


def _png(colour: tuple[int, int, int]) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (8, 16), colour).save(out, format="PNG")
    return out.getvalue()


CHARACTER = InputImage(_png((200, 10, 10)), "image/png")
OUTFIT = InputImage(_png((10, 200, 10)), "image/png")
BACKGROUND = InputImage(_png((10, 10, 200)), "image/jpeg")
RESULT_IMAGE = _png((90, 90, 90))
RESULT_VIDEO = b"\x00\x00\x00\x18ftypmp42 not really a video"


def _provider(double: Muse2ApiDouble, *, key: str = KEY, **kwargs) -> Muse2ApiProvider:
    options = {"poll_seconds": 0.001, "video_timeout_seconds": 5.0} | kwargs
    return Muse2ApiProvider(BASE_URL, key, http=double.client(), **options)


def _task_id(double: Muse2ApiDouble) -> str:
    (task_id,) = double._tasks
    return task_id


async def _video(provider: Muse2ApiProvider, progress: list[float] | None = None):
    async def on_progress(value: float) -> None:
        if progress is not None:
            progress.append(value)

    return await provider.from_first_frame(
        CHARACTER, "dance", seconds=8, size="720x1280", on_progress=on_progress
    )


# -- image edit ----------------------------------------------------------------------------


async def test_an_edit_sends_the_images_in_order_and_returns_the_decoded_image() -> None:
    double = Muse2ApiDouble(image=RESULT_IMAGE)
    media = await _provider(double).edit(
        [CHARACTER, OUTFIT, BACKGROUND], "combine", size="720x1280"
    )

    assert media.data == RESULT_IMAGE
    assert media.mime == "image/png"
    (parts,) = double.edits
    files = [p for p in parts if p.name == "image[]"]
    # The order on the wire, read from the multipart body: character, outfit, background.
    assert [p.data for p in files] == [CHARACTER.data, OUTFIT.data, BACKGROUND.data]
    assert [p.content_type for p in files] == ["image/png", "image/png", "image/jpeg"]
    fields = {p.name: p.data.decode() for p in parts if p.content_type is None}
    assert fields == {
        "prompt": "combine",
        "n": "1",
        "size": "720x1280",
        "response_format": "b64_json",
    }
    assert double.requests[0].headers["authorization"] == f"Bearer {KEY}"


async def test_an_edit_answered_with_a_url_is_fetched_from_the_configured_gateway() -> None:
    # The URL is built on muse2api's public base, which this worker cannot (and must not)
    # reach with the key.
    double = Muse2ApiDouble(image=RESULT_IMAGE, image_answer="url")
    media = await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")

    assert media.data == RESULT_IMAGE
    assert double.hosts() == {HOST}
    assert double.requests[-1].url.path.startswith("/v1/media/img_")


async def test_a_wrong_key_is_permanent_and_says_to_check_the_key() -> None:
    double = Muse2ApiDouble(image=RESULT_IMAGE)
    with pytest.raises(PermanentProviderError) as raised:
        await _provider(double, key="wrong").edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert not isinstance(raised.value, TransientProviderError)
    assert "HTTP 401 invalid_api_key" in str(raised.value)
    assert "MUSE2API_API_KEY" in str(raised.value)
    assert double.edits == []


async def test_a_dead_muse_session_is_permanent_although_its_status_is_502() -> None:
    double = Muse2ApiDouble(image_error=(502, "upstream_auth_failed", "muse.ai session expired"))
    with pytest.raises(PermanentProviderError) as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    message = str(raised.value)
    assert "muse.ai session expired" in message
    assert "import fresh cookies" in message


async def test_a_glitch_upstream_is_transient() -> None:
    double = Muse2ApiDouble(image_error=(502, "upstream_glitch", "Sorry, I ran into a problem"))
    with pytest.raises(TransientProviderError) as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert not isinstance(raised.value, RateLimited)


async def test_a_refusal_upstream_is_permanent_although_its_status_is_502() -> None:
    double = Muse2ApiDouble(image_error=(502, "upstream_refused", "muse.ai answered with text"))
    with pytest.raises(PermanentProviderError, match="answered with text"):
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")


async def test_quota_is_rate_limited_with_the_configured_back_off() -> None:
    double = Muse2ApiDouble(image_error=(429, "upstream_quota_exhausted", "quota used up"))
    with pytest.raises(RateLimited) as raised:
        await _provider(double, rate_limit_backoff_seconds=900).edit(
            [CHARACTER, OUTFIT], "swap", size="720x1280"
        )
    assert isinstance(raised.value, TransientProviderError)
    assert raised.value.retry_after_seconds == 900


async def test_a_retry_after_header_sets_the_back_off() -> None:
    double = Muse2ApiDouble(
        image_error=(429, "rate_limited", "slow down"), image_error_headers={"Retry-After": "42"}
    )
    with pytest.raises(RateLimited) as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert raised.value.retry_after_seconds == 42


async def test_an_empty_prepaid_balance_is_permanent() -> None:
    double = Muse2ApiDouble(image_error=(402, "insufficient_balance", "top up your credit"))
    with pytest.raises(PermanentProviderError, match="402 insufficient_balance"):
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")


async def test_the_key_never_reaches_an_error_message() -> None:
    double = Muse2ApiDouble(image_error=(400, "invalid_request", f"bad header Bearer {KEY}"))
    with pytest.raises(PermanentProviderError) as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert KEY not in str(raised.value)
    assert "[key]" in str(raised.value)


# -- video ---------------------------------------------------------------------------------


async def test_a_video_is_polled_through_queued_and_running_to_succeeded() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, running_polls=3)
    progress: list[float] = []
    media = await _video(_provider(double), progress)

    assert media.data == RESULT_VIDEO
    assert media.mime == "video/mp4"
    assert (media.width, media.height) == (720, 1280)
    (body,) = double.videos
    assert body["prompt"] == "dance"
    assert body["duration"] == 8
    assert body["size"] == "720x1280"
    header, _, payload = body["image"].partition(",")
    assert header == "data:image/png;base64"
    assert base64.b64decode(payload) == CHARACTER.data
    # Progress is reported on every poll that is not finished, and it only rises.
    assert progress == sorted(progress)
    assert progress[0] == 0.0
    assert len(progress) == 4
    # The video was fetched from the configured gateway, not from the public URL.
    assert double.hosts() == {HOST}
    assert double.requests[-1].url.path.startswith("/v1/media/vid_")


async def test_a_failed_task_is_permanent_with_the_gateways_message() -> None:
    double = Muse2ApiDouble(
        video_outcome="failed",
        task_error={"message": "muse.ai refused the first frame", "code": "upstream_refused"},
    )
    with pytest.raises(PermanentProviderError) as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)
    assert "muse.ai refused the first frame" in str(raised.value)


@pytest.mark.parametrize(
    ("code", "message"),
    [
        ("upstream_quota_exhausted", "out of quota"),
        ("interrupted", "interrupted by server restart"),
        ("upstream_glitch", "try again"),
    ],
)
async def test_a_failed_task_is_never_retryable_once_it_was_submitted(
    code: str, message: str
) -> None:
    # A retry would submit (and pay for) a new task; only the user's Regenerate may.
    double = Muse2ApiDouble(video_outcome="failed", task_error={"message": message, "code": code})
    with pytest.raises(PermanentProviderError) as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)
    assert message in str(raised.value)
    assert _task_id(double) in str(raised.value)
    assert len(double.videos) == 1


async def test_a_cancelled_task_is_permanent() -> None:
    with pytest.raises(PermanentProviderError, match="cancelled"):
        await _video(_provider(Muse2ApiDouble(video_outcome="cancelled")))


async def test_a_task_past_its_deadline_is_polled_to_the_end_without_a_second_submit() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, running_polls=15)
    provider = _provider(
        double, poll_seconds=0.01, video_timeout_seconds=0.03, video_max_wait_seconds=5.0
    )
    media = await _video(provider)
    assert media.data == RESULT_VIDEO
    assert len(double.videos) == 1
    polled = {r.url.path for r in double.requests if r.url.path.startswith("/v1/videos/")}
    assert polled == {f"/v1/videos/{_task_id(double)}"}


async def test_a_task_that_never_finishes_fails_permanently_at_the_cap_with_its_task_id() -> None:
    double = Muse2ApiDouble(video_outcome="never")
    started = time.monotonic()
    with pytest.raises(PermanentProviderError, match="not ready after") as raised:
        await _video(
            _provider(
                double, poll_seconds=0.02, video_timeout_seconds=0.05, video_max_wait_seconds=0.2
            )
        )
    assert not isinstance(raised.value, TransientProviderError)
    assert _task_id(double) in str(raised.value)
    assert time.monotonic() - started < 2
    assert len(double.videos) == 1


async def test_a_finished_task_without_a_result_url_is_permanent() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, video_outcome="no_url")
    with pytest.raises(PermanentProviderError, match="no result url") as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)


async def test_an_unknown_task_status_is_not_polled_forever() -> None:
    with pytest.raises(UnusableAnswer, match="unknown task status 'archived'"):
        await _video(_provider(Muse2ApiDouble(video_outcome="odd_status")))


async def test_dropped_polls_do_not_lose_a_paid_generation() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, dropped_polls=2)
    media = await _video(_provider(double))
    assert media.data == RESULT_VIDEO
    assert len(double.videos) == 1


async def test_a_wrong_key_fails_the_video_before_any_task_exists() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    with pytest.raises(PermanentProviderError, match="invalid_api_key"):
        await _video(_provider(double, key="wrong"))
    assert double.videos == []


async def test_a_progress_callback_that_raises_stops_the_poll() -> None:
    # How the worker loop stops a job that was cancelled (its heartbeat answers 409).
    class Cancelled(Exception):
        pass

    async def on_progress(_: float) -> None:
        raise Cancelled

    double = Muse2ApiDouble(video=RESULT_VIDEO, video_outcome="never")
    with pytest.raises(Cancelled):
        await _provider(double).from_first_frame(
            CHARACTER, "dance", seconds=8, size="720x1280", on_progress=on_progress
        )
    polls = [r for r in double.requests if r.method == "GET"]
    assert polls == []


def test_the_task_request_is_json_with_a_data_uri() -> None:
    # Guards the double itself: it refuses a first frame that is not a data URI.
    double = Muse2ApiDouble()
    response = double.handle(
        httpx.Request(
            "POST",
            f"{BASE_URL}/v1/videos",
            headers={"authorization": f"Bearer {KEY}"},
            content=json.dumps({"prompt": "x", "image": "https://example.com/a.png"}),
        )
    )
    assert response.status_code == 400


# -- the cases a first review found --------------------------------------------------------


@pytest.mark.parametrize("code", ["upstream_error", "internal_error"])
async def test_a_task_failed_with_a_generic_code_is_permanent_as_the_plan_says(code: str) -> None:
    # The plan: a failed task is permanent, except the codes that name a cause a retry
    # can outlast (quota, timeout, glitch, restart). See the phase notes.
    double = Muse2ApiDouble(
        video_outcome="failed", task_error={"message": "browser error", "code": code}
    )
    with pytest.raises(PermanentProviderError) as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)


async def test_a_driver_without_the_feature_is_permanent_although_its_status_is_501() -> None:
    double = Muse2ApiDouble(image_error=(501, "not_implemented", "the driver cannot edit images"))
    with pytest.raises(PermanentProviderError) as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert not isinstance(raised.value, TransientProviderError)


async def test_a_dropped_download_of_a_finished_video_is_retried() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, dropped_media=2)
    media = await _video(_provider(double))
    assert media.data == RESULT_VIDEO
    assert len(double.videos) == 1


async def test_a_download_that_keeps_failing_ends_permanent_at_the_cap() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, dropped_media=10_000)
    with pytest.raises(PermanentProviderError, match="connection error") as raised:
        await _video(
            _provider(
                double, poll_seconds=0.01, video_timeout_seconds=0.1, video_max_wait_seconds=0.2
            )
        )
    assert not isinstance(raised.value, TransientProviderError)
    assert _task_id(double) in str(raised.value)
    assert len(double.videos) == 1


async def test_an_edited_image_whose_download_drops_is_fetched_again_not_edited_again() -> None:
    # The edit is paid for once the gateway answers; fetching the same URL again is free.
    double = Muse2ApiDouble(image=RESULT_IMAGE, image_answer="url", dropped_media=2)
    media = await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert media.data == RESULT_IMAGE
    assert len(double.edits) == 1
    media_gets = [r for r in double.requests if r.url.path.startswith("/v1/media/")]
    assert len(media_gets) == 3


async def test_an_edited_image_whose_download_keeps_failing_is_not_edited_again() -> None:
    double = Muse2ApiDouble(image=RESULT_IMAGE, image_answer="url", dropped_media=10_000)
    started = time.monotonic()
    with pytest.raises(PermanentProviderError, match="not edited again") as raised:
        await _provider(double, poll_seconds=0.01, image_download_seconds=0.1).edit(
            [CHARACTER, OUTFIT], "swap", size="720x1280"
        )
    assert not isinstance(raised.value, TransientProviderError)
    assert time.monotonic() - started < 2
    assert len(double.edits) == 1
    media_gets = [r for r in double.requests if r.url.path.startswith("/v1/media/")]
    assert len(media_gets) > 1


async def test_a_public_base_with_a_path_prefix_is_fetched_from_the_configured_gateway() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, public_base="https://muse.public.example/gw")
    media = await _video(_provider(double))
    assert media.data == RESULT_VIDEO
    assert double.hosts() == {HOST}


async def test_polls_wait_at_most_half_a_minute_each() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    await _video(_provider(double, request_timeout_seconds=600))
    polls = [r for r in double.requests if r.method == "GET" and "/v1/videos/" in r.url.path]
    assert polls
    assert all(r.extensions["timeout"]["read"] <= 30 for r in polls)


async def test_the_gateways_words_do_not_reach_a_span() -> None:
    from tests.support.spans import exported_spans

    secret_reply = "muse.ai said: here is the private prompt text"
    double = Muse2ApiDouble(image_error=(502, "upstream_refused", secret_reply))
    with exported_spans() as exporter:
        with pytest.raises(PermanentProviderError, match="private prompt"):
            await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
        spans = exporter.get_finished_spans()
    assert [s.name for s in spans] == ["provider.outfit_image"]
    dumped = " ".join(s.to_json() for s in spans)
    assert "private prompt" not in dumped
    assert spans[0].attributes["http.status_code"] == 502


def test_an_empty_key_is_refused() -> None:
    with pytest.raises(ValueError, match="API key"):
        Muse2ApiProvider(BASE_URL, "")


# -- a task that already exists: reported once, resumed instead of submitted again ---------


class Killed(Exception):
    """Stands for the worker dying right after a step."""


async def _submit_and_die(double: Muse2ApiDouble) -> str:
    """Submits a task and stops (as a killed worker would) once its id was reported."""
    reported: list[str] = []

    async def on_submitted(task_id: str) -> None:
        reported.append(task_id)
        raise Killed

    with pytest.raises(Killed):
        await _provider(double).from_first_frame(
            CHARACTER, "dance", seconds=8, size="720x1280", on_submitted=on_submitted
        )
    assert reported == [_task_id(double)]
    return reported[0]


async def test_the_task_id_is_reported_right_after_submit_before_any_poll() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    seen: list[tuple[str, list[str]]] = []

    async def on_submitted(task_id: str) -> None:
        seen.append((task_id, [f"{r.method} {r.url.path}" for r in double.requests]))

    media = await _provider(double).from_first_frame(
        CHARACTER, "dance", seconds=8, size="720x1280", on_submitted=on_submitted
    )
    assert media.data == RESULT_VIDEO
    assert seen == [(_task_id(double), ["POST /v1/videos"])]


async def test_resume_polls_the_existing_task_and_submits_nothing() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, running_polls=2)
    task_id = await _submit_and_die(double)
    progress: list[float] = []

    async def on_progress(value: float) -> None:
        progress.append(value)

    media = await _provider(double).resume(task_id, on_progress=on_progress)

    assert media.data == RESULT_VIDEO
    assert (media.width, media.height) == (720, 1280)
    assert len(double.videos) == 1
    assert progress  # the lease is renewed while the resumed task runs
    polled = {r.url.path for r in double.requests if r.url.path.startswith("/v1/videos/")}
    assert polled == {f"/v1/videos/{task_id}"}


async def test_resume_of_a_task_that_already_finished_downloads_it_at_once() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO, running_polls=0)
    task_id = await _submit_and_die(double)
    double._tasks[task_id]["_polls"] = 5  # finished upstream while no worker watched it

    media = await _provider(double).resume(task_id)
    assert media.data == RESULT_VIDEO
    assert len(double.videos) == 1


@pytest.mark.parametrize("code", ["interrupted", "upstream_glitch", "upstream_quota_exhausted"])
async def test_a_resumed_task_that_failed_with_a_retryable_code_is_permanent(code: str) -> None:
    double = Muse2ApiDouble(
        video_outcome="failed", task_error={"message": "gateway restarted", "code": code}
    )
    task_id = await _submit_and_die(double)
    with pytest.raises(PermanentProviderError) as raised:
        await _provider(double).resume(task_id)
    assert not isinstance(raised.value, TransientProviderError)
    assert task_id in str(raised.value)
    assert len(double.videos) == 1


async def test_resume_of_a_task_the_gateway_no_longer_knows_is_permanent() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    with pytest.raises(PermanentProviderError, match="not_found") as raised:
        await _provider(double).resume("task_gone")
    assert not isinstance(raised.value, TransientProviderError)
    assert "task_gone" in str(raised.value)
    assert double.videos == []


async def test_resume_keeps_polling_through_dropped_polls() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    task_id = await _submit_and_die(double)
    double.dropped_polls = 3
    media = await _provider(double).resume(task_id)
    assert media.data == RESULT_VIDEO
    assert len(double.videos) == 1


async def test_a_resumed_task_never_ready_fails_at_the_cap() -> None:
    double = Muse2ApiDouble(video_outcome="never")
    task_id = await _submit_and_die(double)
    with pytest.raises(PermanentProviderError, match="not ready after") as raised:
        await _provider(
            double, poll_seconds=0.02, video_timeout_seconds=0.05, video_max_wait_seconds=0.2
        ).resume(task_id)
    assert task_id in str(raised.value)
    assert len(double.videos) == 1


async def test_a_task_id_that_could_not_be_stored_or_polled_safely_fails_without_a_resubmit() -> (
    None
):
    double = Muse2ApiDouble(video=RESULT_VIDEO, task_id_format="task/{:x}?x")
    with pytest.raises(PermanentProviderError, match="task id") as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)
    assert len(double.videos) == 1
    assert not [r for r in double.requests if r.method == "GET"]


async def test_a_resume_that_cannot_reach_the_gateway_still_reports_progress() -> None:
    # The worker's lease callback is how a cancelled job stops; it must run while polls fail.
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    task_id = await _submit_and_die(double)
    double.dropped_polls = 10_000

    class Cancelled(Exception):
        pass

    calls: list[float] = []

    async def on_progress(value: float) -> None:
        calls.append(value)
        if len(calls) == 3:
            raise Cancelled

    with pytest.raises(Cancelled):
        await asyncio.wait_for(_provider(double).resume(task_id, on_progress=on_progress), 5)


async def test_a_resume_that_never_reaches_the_gateway_fails_at_the_cap() -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    task_id = await _submit_and_die(double)
    double.dropped_polls = 10_000
    with pytest.raises(PermanentProviderError, match="could not be polled") as raised:
        await asyncio.wait_for(
            _provider(double, poll_seconds=0.01, video_max_wait_seconds=0.1).resume(task_id), 5
        )
    assert task_id in str(raised.value)
    assert len(double.videos) == 1


# -- a paid request whose answer was lost is not sent again ---------------------------------


def _lose_answer(double: Muse2ApiDouble, method: str, path: str, error: type[Exception]):
    """The gateway takes the request (and starts the paid work), then the answer is lost."""
    original = double.handle

    def handle(request: httpx.Request) -> httpx.Response:
        response = original(request)
        if request.method == method and request.url.path == path:
            raise error("answer lost", request=request)
        return response

    double.handle = handle


@pytest.mark.parametrize("error", [httpx.ReadTimeout, httpx.ReadError, httpx.RemoteProtocolError])
async def test_an_edit_whose_answer_was_lost_is_permanent(error) -> None:
    double = Muse2ApiDouble(image=RESULT_IMAGE)
    _lose_answer(double, "POST", "/v1/images/edits", error)
    with pytest.raises(PermanentProviderError, match="outcome unknown") as raised:
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
    assert not isinstance(raised.value, TransientProviderError)
    assert len(double.edits) == 1


@pytest.mark.parametrize("error", [httpx.ReadTimeout, httpx.ReadError])
async def test_a_video_submit_whose_answer_was_lost_is_permanent(error) -> None:
    double = Muse2ApiDouble(video=RESULT_VIDEO)
    _lose_answer(double, "POST", "/v1/videos", error)
    with pytest.raises(PermanentProviderError, match="outcome unknown") as raised:
        await _video(_provider(double))
    assert not isinstance(raised.value, TransientProviderError)
    assert len(double.videos) == 1


@pytest.mark.parametrize("error", [httpx.ConnectError, httpx.ConnectTimeout])
async def test_a_paid_request_that_never_connected_stays_retryable(error) -> None:
    double = Muse2ApiDouble(image=RESULT_IMAGE)

    def refuse(request: httpx.Request) -> httpx.Response:
        raise error("refused", request=request)

    double.handle = refuse
    with pytest.raises(TransientProviderError):
        await _provider(double).edit([CHARACTER, OUTFIT], "swap", size="720x1280")
