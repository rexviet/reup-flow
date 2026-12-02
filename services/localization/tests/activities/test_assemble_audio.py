"""The dubbed track: each clip where its segment starts, played at its stretch, the
music ducked under the voice, loudness at the goal, and the length of the video."""

import hashlib
import tempfile
from pathlib import Path

import boto3
import pytest
from moto import mock_aws
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from localization.activities.assemble_audio import (
    MAX_MUSIC_GAIN_DB,
    VOICE_UNDER_MUSIC_DB,
    AssembleAudioActivity,
    _mono,
    balance_music_gain,
    build_filter_graph,
    check_length,
    fit_pauses,
    match_gains,
    music_gain_db,
    parse_loudnorm,
    pause_plan,
    render,
    speech_level_db,
    speech_runs,
    voice_gains,
)
from localization.activities.script_document import read_script
from localization.contracts import (
    CollectionSnapshot,
    DubSegment,
    DubSegmentsDocument,
    IngestResult,
    LocalizedScriptRef,
    MixLevels,
)
from localization.providers.errors import PermanentProviderError
from localization.storage.object_store import ObjectStore, tts_cache_key, work_key
from tests.support.audio import (
    RATE,
    db,
    decode,
    integrated_lufs,
    level,
    tone_span_ms,
    true_peak_dbtp,
)
from tests.support.inputs import make_input
from tests.support.tts_fakes import make_clicks, make_wav, put_script, segment

SPEC = make_input()
VIDEO_MS = 8000
MUSIC_HZ = 1000
VOICE_HZ = 300
LOUDNESS = -14.0
PEAK = -1.5


@pytest.fixture
def store():
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket="reup-media")
        yield ObjectStore(client, "reup-media")


def ingest(store: ObjectStore, *, seconds: float = VIDEO_MS / 1000, silent_music=False):
    bgm_key = work_key("7001", 0, "bgm.wav")
    amplitude = 0.0 if silent_music else 0.25
    store.put_bytes(bgm_key, make_wav(seconds, frequency=MUSIC_HZ, amplitude=amplitude))
    return IngestResult(
        vocals_key=work_key("7001", 0, "vocals.wav"),
        bgm_key=bgm_key,
        duration_ms=VIDEO_MS,
        width=1080,
        height=1920,
        fps=30,
    )


def put_clip(store: ObjectStore, name: str, seconds: float, *, spiky=False) -> str:
    key = tts_cache_key(hashlib.sha256(name.encode()).hexdigest())
    wav = make_clicks(seconds) if spiky else make_wav(seconds, frequency=VOICE_HZ, amplitude=0.5)
    store.put_bytes(key, wav)
    return key


def build(store, placements, *, music_seconds=VIDEO_MS / 1000, silent_music=False, spiky=False):
    """`placements`: (start_ms, clip seconds, stretch). Returns what the activity
    takes: the script ref, the segments key and the ingest result."""
    segments, doc_segments = [], []
    for i, (start, seconds, stretch) in enumerate(placements):
        segments.append(segment(i, f"câu {i}", slot_ms=3000, start_ms=start))
        doc_segments.append(
            DubSegment(
                id=i,
                text_vi=f"câu {i}",
                tts_key=put_clip(store, f"clip-{i}", seconds, spiky=spiky),
                duration_ms=round(seconds * 1000),
                stretch_ratio=stretch,
                overflow_unresolved=False,
            )
        )
    script_key = put_script(store, segments, version=2)
    segments_key = work_key("7001", 0, "dub-segments.json")
    document = DubSegmentsDocument(aweme_id="7001", script_version=2, segments=tuple(doc_segments))
    store.put_bytes(segments_key, document.model_dump_json().encode())
    ref = LocalizedScriptRef(script_key=script_key, version=2)
    return ref, segments_key, ingest(store, seconds=music_seconds, silent_music=silent_music)


def activity(store, goal=LOUDNESS) -> AssembleAudioActivity:
    return AssembleAudioActivity(store, loudness_lufs=goal, true_peak_dbtp=PEAK)


async def assemble(store, placements, *, goal=LOUDNESS, **kw):
    ref, segments_key, prep = build(store, placements, **kw)
    result = await ActivityEnvironment().run(
        activity(store, goal).assemble_audio, SPEC, ref, segments_key, prep, 0
    )
    path = Path(tempfile.mkdtemp()) / "dubbed.wav"
    store.download_file(result.audio_key, path, produced_by="dub")
    return result, path


# --- the filter graph -----------------------------------------------------------


def test_the_graph_places_each_clip_at_its_start_and_stretch() -> None:
    graph = build_filter_graph([(2000, 1.0), (5300, 1.15)], 8000)
    assert "[1:a]" in graph and "adelay=2000:all=1" in graph and "atempo=1.000000" in graph
    assert "[2:a]" in graph and "adelay=5300:all=1" in graph and "atempo=1.150000" in graph
    assert "sidechaincompress" in graph
    voice = next(line for line in graph.splitlines() if line.rstrip(";").endswith("[voice]"))
    assert "apad=whole_dur=8.000" in voice
    final = next(line for line in graph.splitlines() if line.rstrip(";").endswith("[mix]"))
    assert "atrim=end=8.000" in final
    music = next(line for line in graph.splitlines() if line.startswith("[0:a]"))
    assert "apad=whole_dur=8.000" in music and "atrim=end=8.000" in music


def test_a_track_with_no_clips_is_just_the_music() -> None:
    graph = build_filter_graph([], 4000)
    assert "sidechaincompress" not in graph
    assert "[mix]" in graph


def test_the_loudness_report_is_read_from_the_end_of_the_output() -> None:
    noisy = b'warning {not json}\n{"input_i": "-20.5", "input_tp": "-3.0"}\nbye'
    assert parse_loudnorm(noisy)["input_i"] == "-20.5"
    with pytest.raises(PermanentProviderError):
        parse_loudnorm(b"nothing useful")


# --- the track ------------------------------------------------------------------


async def test_the_track_is_as_long_as_the_video_and_its_hash_is_of_the_stored_file(
    store: ObjectStore,
) -> None:
    result, path = await assemble(store, [(1000, 1.5, 1.0), (4000, 1.0, 1.0)])
    assert result.audio_key == work_key("7001", 0, "dubbed.wav")
    samples = decode(path)
    assert len(samples) * 1000 / RATE == pytest.approx(VIDEO_MS, abs=50)
    stored = store.get_bytes(result.audio_key, produced_by="dub")
    assert result.audio_sha256 == hashlib.sha256(stored).hexdigest()
    assert result.script_version == 2
    assert result.script_key == work_key("7001", 0, "script.v2.json")


@pytest.mark.parametrize("goal", [-14.0, -16.0])
async def test_the_loudness_is_within_one_lu_of_the_goal(store: ObjectStore, goal: float) -> None:
    _, path = await assemble(store, [(1000, 2.0, 1.0), (4000, 2.0, 1.0)], goal=goal)
    assert integrated_lufs(path) == pytest.approx(goal, abs=1.0)


async def test_a_peaky_voice_stays_under_the_true_peak_ceiling(store: ObjectStore) -> None:
    """Loud clicks reach the loudness goal with a peak far above the ceiling unless
    the ceiling is applied: the configured TRUE_PEAK_DBTP is what holds it down."""
    _, path = await assemble(store, [(1000, 2.0, 1.0), (4000, 2.0, 1.0)], spiky=True)
    assert integrated_lufs(path) == pytest.approx(LOUDNESS, abs=1.0)
    assert true_peak_dbtp(path) <= PEAK + 0.3


async def test_a_clip_starts_where_its_segment_starts(store: ObjectStore) -> None:
    _, path = await assemble(store, [(2000, 1.5, 1.0)])
    span = tone_span_ms(decode(path), VOICE_HZ)
    assert span is not None
    assert span[0] == pytest.approx(2000, abs=60)
    assert span[1] == pytest.approx(3500, abs=60)


async def test_a_clip_is_played_at_its_stretch_ratio(store: ObjectStore) -> None:
    """Two seconds of audio sped up 1.15x take 1.74 s; slowed to 0.85x, 2.35 s."""
    _, path = await assemble(store, [(2000, 2.0, 1.15)])
    span = tone_span_ms(decode(path), VOICE_HZ)
    assert span is not None
    assert span[1] - span[0] == pytest.approx(1739, abs=80)
    _, slow = await assemble(store, [(2000, 2.0, 0.85)])
    span = tone_span_ms(decode(slow), VOICE_HZ)
    assert span is not None
    assert span[1] - span[0] == pytest.approx(2353, abs=80)


async def test_clips_are_placed_independently_of_each_other(store: ObjectStore) -> None:
    _, path = await assemble(store, [(500, 1.0, 1.0), (5000, 1.0, 1.0)])
    samples = decode(path)
    assert level(samples, 600, 1400, VOICE_HZ) > 0.01
    assert level(samples, 5100, 5900, VOICE_HZ) > 0.01
    assert level(samples, 2500, 4500, VOICE_HZ) < 0.005


async def test_the_music_is_ducked_while_the_voice_speaks(store: ObjectStore) -> None:
    _, path = await assemble(store, [(3000, 2.0, 1.0)])
    samples = decode(path)
    under_voice = level(samples, 3300, 4800, MUSIC_HZ)
    alone = level(samples, 5500, 7000, MUSIC_HZ)
    assert alone > 0
    assert db(under_voice / alone) < -6


async def test_music_runs_at_full_level_where_nobody_speaks(store: ObjectStore) -> None:
    """Control for the ducking test: the same music, away from the voice, is not lowered."""
    _, path = await assemble(store, [(5000, 1.0, 1.0)])
    samples = decode(path)
    early = level(samples, 500, 2000, MUSIC_HZ)
    late = level(samples, 6500, 7900, MUSIC_HZ)
    assert abs(db(early / late)) < 2


async def test_music_longer_than_the_video_is_cut_to_it(store: ObjectStore) -> None:
    _, path = await assemble(store, [(1000, 1.0, 1.0)], music_seconds=VIDEO_MS / 1000 + 0.4)
    assert len(decode(path)) * 1000 / RATE == pytest.approx(VIDEO_MS, abs=50)


async def test_music_shorter_than_the_video_is_padded_to_it(store: ObjectStore) -> None:
    _, path = await assemble(store, [(1000, 1.0, 1.0)], music_seconds=VIDEO_MS / 1000 - 0.3)
    assert len(decode(path)) * 1000 / RATE == pytest.approx(VIDEO_MS, abs=50)


async def test_music_shorter_than_the_video_is_padded_even_when_nobody_speaks(
    store: ObjectStore,
) -> None:
    _, path = await assemble(store, [], music_seconds=VIDEO_MS / 1000 - 0.3)
    assert len(decode(path)) * 1000 / RATE == pytest.approx(VIDEO_MS, abs=50)


async def test_a_voice_that_runs_past_the_end_of_the_video_is_cut_there(
    store: ObjectStore,
) -> None:
    """A line that still overflows at the largest stretch is marked and plays; its
    tail is lost at the end of the video. The run must not fail after the speech is
    paid for: 3 s of voice from 7 s, sped up 1.15x, would end at 9.6 s on an 8 s video."""
    result, path = await assemble(store, [(7000, 3.0, 1.15)])
    samples = decode(path)
    assert len(samples) * 1000 / RATE == pytest.approx(VIDEO_MS, abs=50)
    span = tone_span_ms(samples, VOICE_HZ)
    assert span is not None
    assert span[0] == pytest.approx(7000, abs=60)
    assert span[1] == pytest.approx(VIDEO_MS, abs=60)
    assert store.exists(result.audio_key)


def test_a_track_of_the_wrong_length_is_refused_for_good(tmp_path: Path) -> None:
    """With the voice cut to the video, a wrong length can only be a bug in the
    graph; the check is what turns it into a failure and not a drifting track."""
    path = tmp_path / "t.wav"
    path.write_bytes(make_wav(VIDEO_MS / 1000 + 0.5))
    with pytest.raises(ApplicationError) as failure:
        check_length(path, VIDEO_MS)
    assert failure.value.type == "AudioLengthMismatch"
    assert failure.value.non_retryable
    check_length(path, VIDEO_MS + 500)


async def test_a_silent_track_fails_for_good_and_stores_nothing(store: ObjectStore) -> None:
    ref, segments_key, prep = build(store, [], silent_music=True)
    with pytest.raises(ApplicationError) as failure:
        await ActivityEnvironment().run(
            activity(store).assemble_audio, SPEC, ref, segments_key, prep, 0
        )
    assert failure.value.type == "SilentAudio"
    assert not store.exists(work_key("7001", 0, "dubbed.wav"))


async def test_segments_made_for_another_script_version_are_refused(store: ObjectStore) -> None:
    ref, segments_key, prep = build(store, [(1000, 1.0, 1.0)])
    stale = ref.model_copy(update={"version": 3})
    with pytest.raises(ApplicationError) as failure:
        await ActivityEnvironment().run(
            activity(store).assemble_audio, SPEC, stale, segments_key, prep, 0
        )
    assert failure.value.type == "ScriptVersionMismatch"


async def test_the_round_names_the_folder_the_track_is_written_to(store: ObjectStore) -> None:
    ref, segments_key, prep = build(store, [(1000, 1.0, 1.0)])
    result = await ActivityEnvironment().run(
        activity(store).assemble_audio, SPEC, ref, segments_key, prep, 2
    )
    assert result.audio_key == work_key("7001", 2, "dubbed.wav")
    assert store.exists(result.audio_key)


@pytest.mark.parametrize("background", ["music", "silent", "missing"])
@pytest.mark.parametrize("mixed", [False, True])
async def test_a_line_left_out_keeps_the_original_sound(store, background, mixed, tmp_path):
    # The original vocals are a loud tone: where no line is dubbed they play as they were.
    ref, key, prep = build(store, [(1000, 1.0, 1.0)] if mixed else [])
    script = read_script(store, ref.script_key)
    omitted = segment(9, "", start_ms=4000).model_copy(
        update={"status": "unresolved", "reason": "No recoverable speech"}
    )
    put_script(store, [*script.segments, omitted], version=ref.version)
    doc = DubSegmentsDocument.model_validate_json(store.get_bytes(key, produced_by="test"))
    doc = doc.model_copy(
        update={
            "segments": (
                *doc.segments,
                DubSegment(
                    id=9,
                    text_vi="",
                    status="unresolved",
                    reason=omitted.reason,
                    duration_ms=0,
                    stretch_ratio=1.0,
                    overflow_unresolved=False,
                ),
            )
        }
    )
    store.put_bytes(key, doc.model_dump_json().encode())
    if background == "silent":
        store.put_bytes(prep.bgm_key, make_wav(VIDEO_MS / 1000, amplitude=0))
    elif background == "missing":
        prep = prep.model_copy(update={"bgm_key": work_key("7001", 0, "missing-bgm.wav")})
    store.put_bytes(prep.vocals_key, make_wav(VIDEO_MS / 1000, frequency=2100, amplitude=0.8))
    result = await ActivityEnvironment().run(
        activity(store).assemble_audio, SPEC, ref, key, prep, 0
    )
    path = tmp_path / "out.wav"
    store.download_file(result.audio_key, path, produced_by="test")
    check_length(path, VIDEO_MS)
    samples = decode(path)
    # At the omitted slot the original sound plays, whatever the music.
    assert level(samples, 4000, 5000, 2100) > 0.01
    if mixed:
        # Under the dubbed line the original voice is gone.
        assert level(samples, 1300, 1700, 2100) < 0.001


# --- sung segments keep the original sound ------------------------------------------------

SINGING_HZ = 2100


def test_the_graph_lays_the_original_vocals_over_each_kept_span_unducked() -> None:
    graph = build_filter_graph([(500, 1.0)], 8000, [(2000, 4000), (6000, 7000)])
    lines = graph.splitlines()
    # The vocals are the input after the clips, cut to each span, faded in and out there.
    assert any(line.startswith("[2:a]") and "asplit=2[o0][o1]" in line for line in lines)
    first = next(line for line in lines if line.startswith("[o0]"))
    assert "atrim=start=2.000:end=4.000" in first and "adelay=2000:all=1" in first
    assert "afade=t=in:d=0.060" in first and "afade=t=out:st=1.940:d=0.060" in first
    # Only the dub keys the ducker; the kept vocals join the final mix.
    duck = next(line for line in lines if "sidechaincompress" in line)
    assert duck.startswith("[bgm][vkey]")
    final = next(line for line in lines if line.rstrip(";").endswith("[mix]"))
    assert final.startswith("[ducked][vmix][keep]amix=inputs=3")


def test_a_track_of_only_sung_segments_is_the_music_and_the_vocals() -> None:
    graph = build_filter_graph([], 4000, [(0, 4000)])
    assert "sidechaincompress" not in graph
    final = next(line for line in graph.splitlines() if line.rstrip(";").endswith("[mix]"))
    assert final.startswith("[bgm][keep]amix=inputs=2")


def test_the_original_plays_outside_the_dubbed_lines_widened_a_little() -> None:
    from localization.activities.assemble_audio import DUBBED_CLEAR_MS, between_dubbed

    pad = DUBBED_CLEAR_MS
    assert between_dubbed([(1000, 2000), (5000, 6000)], 10_000) == [
        (0, 1000 - pad),
        (2000 + pad, 5000 - pad),
        (6000 + pad, 10_000),
    ]
    # Lines closer together than the clearing leave no gap between them.
    assert between_dubbed([(1000, 2000), (2300, 3000)], 4000) == [(0, 750), (3250, 4000)]
    assert between_dubbed([], 4000) == [(0, 4000)]


def test_without_kept_spans_the_graph_is_what_it_was() -> None:
    assert build_filter_graph([(2000, 1.0)], 8000, []) == build_filter_graph([(2000, 1.0)], 8000)


async def test_a_sung_segment_keeps_the_original_vocals_and_the_music_unducked(store) -> None:
    ref, key, prep = build(store, [(500, 1.0, 1.0)])
    script = read_script(store, ref.script_key)
    sung = segment(5, "lời bài hát", start_ms=3000, slot_ms=3000).model_copy(
        update={"keep_original": True}
    )
    put_script(store, [*script.segments, sung], version=ref.version)
    doc = DubSegmentsDocument.model_validate_json(store.get_bytes(key, produced_by="test"))
    kept = DubSegment(
        id=5,
        text_vi="lời bài hát",
        duration_ms=0,
        stretch_ratio=1.0,
        overflow_unresolved=False,
        keep_original=True,
    )
    store.put_bytes(
        key, doc.model_copy(update={"segments": (*doc.segments, kept)}).model_dump_json().encode()
    )
    store.put_bytes(prep.vocals_key, make_wav(VIDEO_MS / 1000, frequency=SINGING_HZ, amplitude=0.5))
    result = await ActivityEnvironment().run(
        activity(store).assemble_audio, SPEC, ref, key, prep, 0
    )
    path = Path(tempfile.mkdtemp()) / "out.wav"
    store.download_file(result.audio_key, path, produced_by="test")
    check_length(path, VIDEO_MS)
    samples = decode(path)
    # The original vocals sound over the sung span and everywhere else no line is dubbed,
    # not under the dubbed line (its slot runs from 500 ms to 3.5 s, cleared 250 ms more).
    assert level(samples, 3800, 5700, SINGING_HZ) > 0.01
    assert level(samples, 6300, 7900, SINGING_HZ) > 0.01
    assert level(samples, 300, 3700, SINGING_HZ) < 0.001
    # Nothing ducks the music under the singing: it is as loud as where nobody speaks.
    assert abs(db(level(samples, 3300, 5700, MUSIC_HZ) / level(samples, 6300, 7900, MUSIC_HZ))) < 2


def test_original_voice_runs_quietly_under_the_dub_and_not_over_sung_spans():
    graph = build_filter_graph([(1000, 1.0)], 10_000, [(4000, 6000)], under=0.3)
    # One decoded vocals stream feeds both the sung spans and the quiet layer.
    assert "[2:a]" in graph and "asplit=2[vk][vu]" in graph
    assert "[vu]volume=0.3000,volume=0:enable='between(t,4.000,6.000)'[under]" in graph
    # The quiet layer is mixed after the ducker: it neither keys it nor is ducked.
    assert "[ducked][vmix][keep][under]amix=inputs=4" in graph
    assert "[under]" not in graph.split("sidechaincompress")[0].split("[voice]")[-1]


def test_quiet_original_voice_without_sung_spans_or_clips():
    only_dub = build_filter_graph([(0, 1.0)], 5_000, None, under=0.3)
    assert "[2:a]" in only_dub and "[ducked][vmix][under]amix=inputs=3" in only_dub
    none_spoken = build_filter_graph([], 5_000, None, under=0.3)
    assert "[bgm][under]amix=inputs=2" in none_spoken
    assert "under" not in build_filter_graph([(0, 1.0)], 5_000, None)


def test_the_music_gain_is_applied_before_the_music_is_ducked() -> None:
    graph = build_filter_graph([(0, 1.0)], 5_000, music_gain_db=-4.8)
    assert "volume=-4.800dB,apad" in graph
    assert "volume" not in build_filter_graph([(0, 1.0)], 5_000)


def test_nothing_spoken_leaves_the_music_alone(tmp_path: Path) -> None:
    music = tmp_path / "music.wav"
    music.write_bytes(make_wav(2.0, frequency=MUSIC_HZ, amplitude=0.25))
    assert (
        balance_music_gain(bgm=music, clips=[], placements=[], duration_ms=2000, work=tmp_path) == 0
    )


@pytest.mark.parametrize("music_amplitude", [0.05, 0.9])
def test_the_voice_sits_under_the_music_whatever_the_music_level(
    tmp_path: Path, music_amplitude: float
) -> None:
    music = tmp_path / "music.wav"
    music.write_bytes(make_wav(4.0, frequency=MUSIC_HZ, amplitude=music_amplitude))
    clip = tmp_path / "clip.wav"
    clip.write_bytes(make_wav(2.0, frequency=VOICE_HZ, amplitude=0.25))
    work = tmp_path / "work"
    work.mkdir()
    gain = balance_music_gain(
        bgm=music, clips=[clip], placements=[(1000, 1.0)], duration_ms=4000, work=work
    )
    # Loud music is brought down and quiet music up, to the same relative level.
    assert (gain < 0) == (music_amplitude > 0.25)
    voice = integrated_lufs(work / "balance-voice.wav")
    heard = integrated_lufs(work / "balance-music.wav")
    assert abs((voice - heard) - VOICE_UNDER_MUSIC_DB) < 0.5


# --- the collection's music offset -------------------------------------------------


def with_offset(offset_db: float):
    return SPEC.model_copy(
        update={
            "collection": CollectionSnapshot(
                id="0b6f3c1e-2d4a-4f8e-9a51-7c2e8d9f0a13", name="x", bgm_offset_db=offset_db
            )
        }
    )


async def music_against_voice_db(store, spec) -> float:
    """How loud the music is where nobody speaks, against the voice: loudness
    normalisation moves both together, so only the music's own gain changes this."""
    ref, segments_key, prep = build(store, [(1000, 2.0, 1.0)])
    result = await ActivityEnvironment().run(
        activity(store).assemble_audio, spec, ref, segments_key, prep, 0
    )
    path = Path(tempfile.mkdtemp()) / "dubbed.wav"
    store.download_file(result.audio_key, path, produced_by="test")
    samples = decode(path)
    return db(level(samples, 4500, 7500, MUSIC_HZ) / level(samples, 1200, 2800, VOICE_HZ))


async def test_the_collection_offset_lowers_the_music_by_that_many_db(store) -> None:
    plain = await music_against_voice_db(store, SPEC)
    quieter = await music_against_voice_db(store, with_offset(-6.0))
    assert quieter - plain == pytest.approx(-6.0, abs=1.0)


async def test_a_collection_without_an_offset_leaves_the_music_as_the_balance_sets_it(
    store,
) -> None:
    plain = await music_against_voice_db(store, SPEC)
    unset = SPEC.model_copy(
        update={"collection": CollectionSnapshot(id=with_offset(0).collection.id, name="x")}
    )
    assert await music_against_voice_db(store, unset) == pytest.approx(plain, abs=0.3)


async def test_the_offset_reaches_a_track_where_nobody_speaks(store) -> None:
    """Nothing is spoken (the balance gives 0 at once), yet the music still moves
    against the original vocals that are kept."""

    async def music_against_singing(spec) -> float:
        ref, key, prep = build(store, [])
        sung_line = segment(5, "lời", start_ms=1000, slot_ms=3000)
        put_script(store, [sung_line.model_copy(update={"keep_original": True})], version=2)
        sung = DubSegment(
            id=5,
            text_vi="lời",
            duration_ms=0,
            stretch_ratio=1.0,
            overflow_unresolved=False,
            keep_original=True,
        )
        store.put_bytes(
            key,
            DubSegmentsDocument(aweme_id="7001", script_version=2, segments=(sung,))
            .model_dump_json()
            .encode(),
        )
        store.put_bytes(
            prep.vocals_key, make_wav(VIDEO_MS / 1000, frequency=SINGING_HZ, amplitude=0.5)
        )
        result = await ActivityEnvironment().run(
            activity(store).assemble_audio, spec, ref, key, prep, 0
        )
        path = Path(tempfile.mkdtemp()) / "out.wav"
        store.download_file(result.audio_key, path, produced_by="test")
        samples = decode(path)
        return db(level(samples, 1300, 3700, MUSIC_HZ) / level(samples, 1300, 3700, SINGING_HZ))

    plain = await music_against_singing(SPEC)
    quieter = await music_against_singing(with_offset(-6.0))
    assert quieter - plain == pytest.approx(-6.0, abs=1.0)


@pytest.mark.parametrize(
    ("balance", "offset", "total"),
    [
        (0.0, -6.0, -6.0),
        (-3.5, 2.0, -1.5),
        (20.0, 10.0, MAX_MUSIC_GAIN_DB),
        (-20.0, -10.0, -MAX_MUSIC_GAIN_DB),
        (0.0, 30.0, MAX_MUSIC_GAIN_DB),
    ],
)
def test_the_offset_is_added_to_the_balance_and_the_sum_is_held_within_bounds(
    balance, offset, total
) -> None:
    assert music_gain_db(balance, offset) == total


# --- reusing a full mix's levels ----------------------------------------------------


def _render(tmp_path: Path, name: str, clicks: bool, levels: MixLevels | None = None):
    """A mix of music and two lines; `clicks` makes the second a train of loud clicks."""
    music = tmp_path / "music.wav"
    music.write_bytes(make_wav(VIDEO_MS / 1000, frequency=MUSIC_HZ, amplitude=0.3))
    first, second = tmp_path / "first.wav", tmp_path / f"second-{clicks}.wav"
    first.write_bytes(make_wav(2.0, frequency=VOICE_HZ, amplitude=0.25))
    second.write_bytes(make_clicks(2.0) if clicks else make_wav(2.0, frequency=VOICE_HZ))
    work, out = tmp_path / name, tmp_path / f"{name}.wav"
    work.mkdir()
    made = render(
        bgm=music,
        clips=[first, second],
        placements=[(1000, 1.0), (4500, 1.0)],
        duration_ms=VIDEO_MS,
        out=out,
        work=work,
        target=LOUDNESS,
        peak=PEAK,
        levels=levels,
    )
    return made, out


def test_a_full_mix_reports_the_levels_it_was_made_with(tmp_path: Path) -> None:
    levels, out = _render(tmp_path, "full", clicks=False)
    assert levels.loudness_gain_db is not None
    assert integrated_lufs(out) == pytest.approx(LOUDNESS, abs=1.0)


def test_a_remix_with_the_levels_sounds_as_a_full_mix_of_it_would(tmp_path: Path) -> None:
    """A revoice changes a line and reuses the project's levels instead of measuring the
    whole track again: it is as loud as measuring would make it, and as long."""
    levels, _ = _render(tmp_path, "first", clicks=False)
    reused, out = _render(tmp_path, "reused", clicks=False, levels=levels)
    _, fresh = _render(tmp_path, "fresh", clicks=False)
    assert reused == levels
    assert integrated_lufs(out) == pytest.approx(integrated_lufs(fresh), abs=0.5)
    assert len(decode(out)) == len(decode(fresh))


def test_a_remix_with_the_levels_stays_under_the_true_peak_ceiling(tmp_path: Path) -> None:
    """The line changed to something far peakier than the levels were measured on: the
    limiter, not a new measurement, holds the ceiling."""
    levels, _ = _render(tmp_path, "first", clicks=False)
    _, out = _render(tmp_path, "peaky", clicks=True, levels=levels)
    assert true_peak_dbtp(out) <= PEAK + 0.3


async def test_the_dubbed_track_carries_the_levels_it_was_mixed_with(store) -> None:
    result, _ = await assemble(store, [(1000, 2.0, 1.0)])
    assert result.levels is not None and result.levels.loudness_gain_db is not None


# --- matching each line to the original voice --------------------------------------


def _tones(path: Path, parts: list[tuple[float, float]]) -> Path:
    """A mono WAV of tones at VOICE_HZ, one per (seconds, amplitude) in `parts`."""
    import wave

    import numpy as np

    rate = 16000
    chunks = [
        amplitude * np.sin(2 * np.pi * VOICE_HZ * np.arange(int(seconds * rate)) / rate)
        for seconds, amplitude in parts
    ]
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes((np.concatenate(chunks) * 32767).astype("<i2").tobytes())
    return path


def test_a_line_takes_the_gain_that_brings_it_to_the_original() -> None:
    assert match_gains([-10.0, -20.0], [-16.0, -16.0]) == [6.0, -4.0]


def test_a_line_gain_is_held_within_its_bounds() -> None:
    assert match_gains([0.0, -40.0], [-20.0, -10.0]) == [12.0, -12.0]


def test_a_line_without_a_level_takes_the_median_of_the_others() -> None:
    assert match_gains([-10.0, None, -12.0, -14.0], [-16.0, -16.0, None, -16.0]) == [
        6.0,
        4.0,
        4.0,
        2.0,
    ]
    assert match_gains([None], [-16.0]) == [0.0]


def test_silence_has_no_speech_level() -> None:
    import numpy as np

    assert speech_level_db(np.zeros(16000, dtype=np.float32)) is None
    assert speech_level_db(np.ones(10, dtype=np.float32)) is None


def test_the_speech_level_leaves_out_the_pauses() -> None:
    import numpy as np

    t = np.arange(16000) / 16000
    tone = (0.5 * np.sin(2 * np.pi * 300 * t)).astype(np.float32)
    with_pause = np.concatenate([tone, np.zeros(16000, dtype=np.float32)])
    assert speech_level_db(with_pause) == pytest.approx(speech_level_db(tone), abs=0.1)


def test_each_clip_is_matched_to_the_original_over_its_own_span(tmp_path: Path) -> None:
    """The actor shouts the first line and speaks the second 20 dB softer; the dub reads
    both alike. The first is lifted and the second lowered, 20 dB apart."""
    vocals = _tones(tmp_path / "vocals.wav", [(4.0, 0.4), (4.0, 0.04)])
    clip = _tones(tmp_path / "clip.wav", [(2.0, 0.1)])
    loud, soft = voice_gains(vocals, [clip, clip], [(1000, 1.0), (4500, 1.0)])
    assert loud == pytest.approx(12.0, abs=0.2)
    assert loud - soft == pytest.approx(20.0, abs=0.5)


def test_the_graph_sets_each_clip_to_its_gain() -> None:
    graph = build_filter_graph([(0, 1.0), (2000, 1.2)], VIDEO_MS, gains=[3.5, -2.0])
    assert "volume=3.500dB,atempo=1.000000" in graph
    assert "volume=-2.000dB,atempo=1.200000" in graph


def test_levels_from_before_matching_are_measured_again(tmp_path: Path) -> None:
    """A project first mixed without matching keeps levels that do not fit a matched
    mix: its remix measures again, and keeps levels that say it is matched."""
    music = tmp_path / "music.wav"
    music.write_bytes(make_wav(VIDEO_MS / 1000, frequency=MUSIC_HZ, amplitude=0.3))
    vocals = _tones(tmp_path / "vocals.wav", [(8.0, 0.3)])
    clip = _tones(tmp_path / "clip.wav", [(2.0, 0.05)])
    stale = MixLevels(music_balance_db=0.0, loudness_gain_db=20.0)
    made = render(
        bgm=music,
        clips=[clip],
        placements=[(1000, 1.0)],
        duration_ms=VIDEO_MS,
        out=tmp_path / "out.wav",
        work=tmp_path,
        target=LOUDNESS,
        peak=PEAK,
        vocals=vocals,
        under=0.25,
        levels=stale,
    )
    assert made.voice_matched
    assert made.loudness_gain_db != stale.loudness_gain_db
    assert integrated_lufs(tmp_path / "out.wav") == pytest.approx(LOUDNESS, abs=1.0)


# --- keeping time with the actor's pauses --------------------------------------------


def test_speech_runs_split_at_pauses_long_enough() -> None:
    import numpy as np

    rate = 16000
    tone = lambda s: 0.3 * np.sin(2 * np.pi * 300 * np.arange(int(s * rate)) / rate)  # noqa: E731
    gap = lambda s: np.zeros(int(s * rate))  # noqa: E731
    x = np.concatenate([tone(0.5), gap(0.4), tone(0.5), gap(0.1), tone(0.3)]).astype(np.float32)
    assert speech_runs(x, 250) == [(0, 500), (900, 1800)]
    assert speech_runs(x, 50) == [(0, 500), (900, 1400), (1500, 1800)]
    assert speech_runs(np.zeros(16000, dtype=np.float32), 250) == []


def test_a_line_with_the_actors_phrasing_starts_each_phrase_with_theirs() -> None:
    """Name, pause, the rest: the dub's second phrase moves to where the actor's starts."""
    assert pause_plan([(0, 400), (550, 1800)], [(0, 500), (1100, 2500)], 1900, 2600) == [550]


def test_a_line_short_of_the_actors_end_shares_the_time_among_its_pauses() -> None:
    """Three dubbed phrases over one drawn-out original phrase: the time it is short of
    their end, less the tail it keeps, goes to its two pauses, by their length."""
    extra = pause_plan([(0, 440), (620, 1120), (1320, 1990)], [(0, 2530)], 2186, 2540)
    assert extra == [222, 248]


def test_a_line_never_grows_past_its_slot() -> None:
    """Its last word ends at 1000 ms and it keeps 80 ms after it: 420 ms fill a 1500 ms
    slot, though the actor's second phrase starts later still."""
    assert pause_plan([(0, 400), (600, 1000)], [(0, 400), (2000, 3000)], 1100, 1500) == [420]


def test_a_line_already_in_time_or_without_pauses_is_left_alone() -> None:
    assert pause_plan([(0, 900), (1000, 1950)], [(0, 2000)], 2000, 2100) == [0]
    assert pause_plan([(0, 1500)], [(0, 400), (1500, 2500)], 1500, 2600) == []


def test_a_fitted_clip_has_its_second_phrase_where_the_actors_is(tmp_path: Path) -> None:
    vocals = _tones(tmp_path / "vocals.wav", [(0.5, 0.3), (0.6, 0.0), (0.9, 0.3), (1.0, 0.0)])
    clip = _tones(tmp_path / "clip.wav", [(0.4, 0.1), (0.15, 0.0), (0.6, 0.1)])
    (fitted,) = fit_pauses(_mono(vocals), [clip], [(0, 1.0)], [2200], tmp_path)
    assert fitted != clip
    phrases = speech_runs(_mono(fitted), 120)
    assert phrases[1][0] == pytest.approx(1100, abs=60)


def test_a_sped_up_clip_is_not_fitted(tmp_path: Path) -> None:
    import numpy as np

    clip = _tones(tmp_path / "clip.wav", [(0.4, 0.1), (0.15, 0.0), (0.6, 0.1)])
    track = np.zeros(16000 * 3, dtype=np.float32)
    assert fit_pauses(track, [clip], [(0, 1.2)], [900], tmp_path) == [clip]


def test_a_pause_grows_only_so_far() -> None:
    """An actor who speaks slowly straight through is not followed with long silences;
    one who really pauses is, up to a point."""
    assert pause_plan([(0, 500), (700, 1200)], [(0, 4000)], 1300, 4200) == [400]
    assert pause_plan([(0, 500), (700, 1200)], [(0, 500), (3000, 4000)], 1300, 4200) == [1500]
