#!/usr/bin/env python
"""Spike: can Gemini video understanding cut a long video into a beat-synced edit of a song?

Input:  a short song (mp3/wav/m4a) and a long video (10+ minutes).
Output: an edit decision list (one source clip per musical slot of the song) and
        an mp4 where those clips play back to back over the song, cut on bar lines.

Pipeline (every step writes its result into --out, so a rerun skips finished steps;
delete a step's file to redo it):
    1 probe    ffprobe both inputs                                 probe.json
    2 beats    librosa: tempo, beats, bar lines, loudness per beat beats.json
    3 lyrics   song lyrics with timestamps: Gemini | VoiceStudio STT | a file   lyrics.json
    4 slots    split the song into edit slots on bar lines, preferring bars
               where a lyric line starts                           slots.json
    5 upload   Files API upload of video + song, cached until expiry uploads.json
    6 pick     one Gemini call sees the video (frames + audio) and the song and
               picks a source moment for every slot                pick-<mode>.json
    7 fit      force each clip to its slot's exact length, clamp to the video,
               flag reused moments                                 edl-<mode>.json
    8 render   ffmpeg: trim, scale, concat, lay the song under it   edit-<mode>.mp4

<mode> is static or agentic; --processing both runs the two picks in parallel and
renders both, so the modes can be compared on the same slots (report.json "modes").

What this proves:   whether one Gemini call can find highlights in a 10+ minute video
                    and match them to the song's mood and lyrics; how close its
                    timestamps land; token cost and wall time (report.json).
What it does NOT:   cut precision below one sampled frame (1 fps by default); true
                    downbeat detection (bar 1 is assumed to start on the first beat);
                    transitions, effects or a FilmCraft project (FilmCraft is alpha and
                    has no declarative timeline input; ffmpeg renders here).

Setup (once):
    uv venv -p 3.12 <venv>
    VIRTUAL_ENV=<venv> uv pip install google-genai librosa soundfile
    export GEMINI_API_KEY=...          # or GOOGLE_API_KEY

Run:
    <venv>/bin/python scripts/spike-video-highlight-beat-sync.py \
        --song data/spikes/beat-sync/song.mp3 \
        --video data/spikes/beat-sync/source.mp4 \
        --out data/spikes/beat-sync/run-1

Useful switches:
    --lyrics stt                 use VoiceStudio STT (http://127.0.0.1:3900) instead of Gemini
    --lyrics-file x.json         use lyrics you already have (VoiceStudio verbose_json, or
                                 {"lines": [{"start", "end", "text"}]})
    --song-vocals vocals.wav     send this stem to STT instead of the full mix (demucs output)
    --video-transcript stt       add VoiceStudio subtitles of the video to the prompt, for
                                 when the model's own audio layer misses the speech
    --processing agentic         Gemini's agentic video mode (recommended for >5-10 min
                                 videos on the models that support it)
    --processing both            run static and agentic side by side and compare
    --provider openrouter        go through OpenRouter (OPENROUTER_API_KEY) instead of the
                                 Gemini API; the video is sent as a small 1 fps proxy
    --size 1080x1920             output frame (letterboxed); default is the source size
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

AUDIO_MIME = {".mp3": "audio/mp3", ".wav": "audio/wav", ".m4a": "audio/m4a",
              ".aac": "audio/aac", ".flac": "audio/flac", ".ogg": "audio/ogg"}
VIDEO_MIME = {".mp4": "video/mp4", ".mov": "video/mov", ".webm": "video/webm",
              ".mkv": "video/mp4", ".avi": "video/avi"}


# ---------------------------------------------------------------- cache helpers

def cached(out, name, build):
    """Return out/name if it exists, else build() it, save it, and return it."""
    path = out / name
    if path.exists():
        print(f"[skip] {name} exists", flush=True)
        return json.loads(path.read_text())
    started = time.monotonic()
    value = build()
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    print(f"[done] {name} in {time.monotonic() - started:.1f}s", flush=True)
    return value


def run(cmd):
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


# ---------------------------------------------------------------- 1 probe

def probe(path):
    info = json.loads(run(["ffprobe", "-v", "error", "-print_format", "json",
                           "-show_format", "-show_streams", str(path)]))
    video = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    result = {"path": str(path), "duration_s": float(info["format"]["duration"])}
    if video:
        num, den = video.get("avg_frame_rate", "30/1").split("/")
        result.update(width=video["width"], height=video["height"],
                      fps=round(float(num) / float(den or 1), 3))
    return result


# ---------------------------------------------------------------- 2 beats

def beats(song, beats_per_bar):
    import librosa
    import numpy as np
    # Decode with ffmpeg: soundfile cannot open m4a/aac, which is what phone exports give.
    sr = 22050
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(song), "-vn", "-ac", "1", "-ar", str(sr),
                          "-f", "f32le", "-"], check=True, capture_output=True).stdout
    y = np.frombuffer(pcm, dtype=np.float32)
    tempo, frames = librosa.beat.beat_track(y=y, sr=sr, units="frames")
    times = librosa.frames_to_time(frames, sr=sr)
    rms = librosa.feature.rms(y=y)[0]
    rms_t = librosa.times_like(rms, sr=sr)
    edges = list(times) + [len(y) / sr]
    loud = [float(rms[(rms_t >= a) & (rms_t < b)].mean()) if b > a else 0.0
            for a, b in zip(edges[:-1], edges[1:])]
    peak = max(loud) or 1.0
    return {
        "tempo_bpm": round(float(np.atleast_1d(tempo)[0]), 2),
        "beats_per_bar": beats_per_bar,
        "beat_times": [round(float(t), 3) for t in times],
        "bar_times": [round(float(t), 3) for t in times[::beats_per_bar]],
        "beat_energy": [round(v / peak, 3) for v in loud],
        "assumption": "first detected beat is a downbeat; no downbeat tracking",
    }


# ---------------------------------------------------------------- 3 lyrics

def voicestudio_stt(audio_path, base_url, model):
    """VoiceStudio OpenAI-compatible STT; returns its verbose_json body."""
    boundary = "beat-sync-spike-" + uuid.uuid4().hex
    fields = [("model", model), ("response_format", "verbose_json"), ("temperature", "0"),
              ("timestamp_granularities[]", "segment")]
    parts = [(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n').encode()
             for k, v in fields]
    parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                  'filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode())
    parts += [Path(audio_path).read_bytes(), f"\r\n--{boundary}--\r\n".encode()]
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
    if os.environ.get("VOICESTUDIO_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["VOICESTUDIO_API_KEY"]
    request = urllib.request.Request(base_url.rstrip("/") + "/v1/audio/transcriptions",
                                     data=b"".join(parts), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=1800) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise SystemExit(f"VoiceStudio STT returned HTTP {error.code}") from None
    except urllib.error.URLError as error:
        raise SystemExit(f"VoiceStudio STT unreachable at {base_url}: {error.reason}") from None


def to_wav(src, dst):
    run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", str(dst)])
    return dst


def lines_from(body):
    """Normalise VoiceStudio verbose_json or {"lines": [...]} to [{start, end, text}]."""
    rows = body.get("lines") or body.get("segments") or []
    return [{"start": round(float(r["start"]), 2), "end": round(float(r["end"]), 2),
             "text": r.get("text", "").strip()} for r in rows if r.get("text", "").strip()]


LYRICS_SCHEMA = {
    "type": "object",
    "properties": {
        "language": {"type": "string"},
        "lines": {"type": "array", "items": {
            "type": "object",
            "properties": {"start": {"type": "number"}, "end": {"type": "number"},
                           "text": {"type": "string"}},
            "required": ["start", "end", "text"]}},
    },
    "required": ["language", "lines"],
}


def gemini_lyrics(backend, model):
    prompt = ("Transcribe the sung lyrics of this song. Return one entry per sung line, with "
              "start and end in seconds from the start of the audio (decimals allowed). "
              "Skip purely instrumental parts. Keep the original language; do not translate.")
    body, usage = backend.ask(model, [backend.song_part(), {"type": "text", "text": prompt}],
                              LYRICS_SCHEMA, "lyrics")
    return {"source": f"gemini via {backend.name}", "model": model, "language": body.get("language"),
            "lines": lines_from(body), "usage": usage}


# ---------------------------------------------------------------- 4 slots

def slots(beat_info, lyric_lines, song_duration, min_s, max_s, target_s):
    bars = [t for t in beat_info["bar_times"] if 0 < t < song_duration]
    bounds = sorted(set([0.0] + bars + [song_duration]))
    line_starts = [line["start"] for line in lyric_lines]
    near_line = lambda t: any(abs(t - s) <= 0.35 for s in line_starts)
    cuts, cur = [0.0], 0.0
    while cur < song_duration - 1e-6:
        options = [b for b in bounds if min_s <= b - cur <= max_s]
        if not options:
            later = [b for b in bounds if b - cur >= min_s]
            nxt = later[0] if later else song_duration
        else:
            on_line = [b for b in options if near_line(b)]
            pool = on_line or options
            nxt = min(pool, key=lambda b: abs((b - cur) - target_s))
        cuts.append(nxt)
        cur = nxt
    if len(cuts) > 2 and cuts[-1] - cuts[-2] < min_s:
        cuts.pop(-2)  # fold a short tail into the slot before it

    beat_t, energy = beat_info["beat_times"], beat_info["beat_energy"]
    result = []
    for i, (a, b) in enumerate(zip(cuts[:-1], cuts[1:])):
        e = [energy[j] for j, t in enumerate(beat_t) if a <= t < b]
        words = " / ".join(line["text"] for line in lyric_lines if line["start"] < b and line["end"] > a)
        result.append({"slot": i, "start": round(a, 3), "end": round(b, 3),
                       "duration": round(b - a, 3), "energy": round(sum(e) / len(e), 2) if e else 0.0,
                       "lyrics": words})
    return result


# ---------------------------------------------------------------- 5 upload

def file_key(path):
    st = path.stat()
    return hashlib.sha1(f"{path.resolve()}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()


def upload(client, out, path, mime):
    cache_path = out / "uploads.json"
    cache = json.loads(cache_path.read_text()) if cache_path.exists() else {}
    key = file_key(path)
    hit = cache.get(key)
    if hit:
        try:
            remote = client.files.get(name=hit["name"])
            if remote.state and remote.state.name == "ACTIVE":
                print(f"[skip] upload {path.name}: reusing {hit['name']}", flush=True)
                return hit
        except Exception:
            pass  # expired or deleted; upload again
    print(f"[....] uploading {path.name} ({path.stat().st_size / 1e6:.1f} MB)", flush=True)
    started = time.monotonic()
    remote = client.files.upload(file=str(path), config={"mime_type": mime, "display_name": path.name})
    while not remote.state or remote.state.name == "PROCESSING":
        time.sleep(5)
        remote = client.files.get(name=remote.name)
    if remote.state.name != "ACTIVE":
        raise SystemExit(f"File {path.name} ended in state {remote.state.name}: {remote.error}")
    hit = {"name": remote.name, "uri": remote.uri, "mime_type": remote.mime_type,
           "expiration_time": str(remote.expiration_time),
           "upload_and_processing_s": round(time.monotonic() - started, 1)}
    cache[key] = hit
    cache_path.write_text(json.dumps(cache, indent=2) + "\n")
    print(f"[done] upload {path.name} in {hit['upload_and_processing_s']}s", flush=True)
    return hit


def file_part(uploaded, kind, **extra):
    return {"type": kind, "uri": uploaded["uri"], "mime_type": uploaded["mime_type"], **extra}


# ---------------------------------------------------------------- Gemini call

def interact(client, model, parts, schema, poll_s=5):
    """Run one background interaction to completion and return (parsed JSON, usage)."""
    interaction = client.interactions.create(
        model=model, background=True, input=parts,
        response_format={"type": "text", "mime_type": "application/json", "schema": schema},
        response_mime_type="application/json")
    while interaction.status in ("in_progress", "queued"):
        time.sleep(poll_s)
        interaction = client.interactions.get(interaction.id)
    if interaction.status != "completed":
        raise SystemExit(f"Interaction {interaction.id} ended as {interaction.status}")
    usage = interaction.usage.model_dump(exclude_none=True) if interaction.usage else {}
    return json.loads(interaction.output_text), usage


# ---------------------------------------------------------------- backends

class GoogleBackend:
    """Gemini API direct: Files API upload + Interactions API (GEMINI_API_KEY / GOOGLE_API_KEY)."""
    name = "google"

    def __init__(self, args, song_mime, video_mime):
        from google import genai
        self.client, self.args = genai.Client(), args
        self.mimes = {"song": (args.song, song_mime), "video": (args.video, video_mime)}
        self.uploads = {}

    def prepare(self):
        for kind in ("video", "song"):
            self._upload(kind)

    def _upload(self, kind):
        if kind not in self.uploads:
            path, mime = self.mimes[kind]
            self.uploads[kind] = upload(self.client, self.args.out, path, mime)
        return self.uploads[kind]

    def song_part(self):
        return file_part(self._upload("song"), "audio")

    def video_part(self, mode):
        if mode == "agentic":
            # The model decides how to watch; fps, layers and resolution do not apply.
            return file_part(self._upload("video"), "video", processing="agentic")
        a = self.args
        return file_part(self._upload("video"), "video", resolution=a.resolution, processing={
            "type": "static", "fps": a.fps,
            "content_layers": [x.strip() for x in a.layers.split(",") if x.strip()]})

    def ask(self, model, parts, schema, label):
        return interact(self.client, model, parts, schema)


class OpenRouterBackend:
    """OpenRouter chat/completions (OPENROUTER_API_KEY).

    OpenRouter has no file upload, so the video goes inline as a base64 data URL; it is
    first shrunk to a proxy (1 fps, short side --proxy-height, mono 16 kHz audio).
    Timestamps are unchanged, and Gemini samples 1 fps anyway. Video calls are pinned to
    Google AI Studio, the only route that accepts the static/agentic processing field;
    --fps, --layers and --resolution do not pass through.
    """
    name = "openrouter"

    def __init__(self, args, song_mime, video_mime):
        self.args = args
        self.key = os.environ.get("OPENROUTER_API_KEY")
        if not self.key:
            raise SystemExit("OPENROUTER_API_KEY is not set")
        self.base = os.environ.get("OPENROUTER_BASE_URL") or "https://openrouter.ai/api/v1"
        self._b64 = {}

    def prepare(self):
        self._data("video"), self._data("song")

    def _data(self, kind):
        if kind not in self._b64:
            out = self.args.out
            if kind == "video":
                path = out / f"proxy-{self.args.proxy_height}p-1fps.mp4"
                cmd = ["-vf", f"fps=1,scale=-2:{self.args.proxy_height}", "-c:v", "libx264",
                       "-preset", "veryfast", "-crf", "32", "-g", "10",
                       "-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "24k"]
                src = self.args.video
            else:
                path, cmd, src = out / "song.mp3", ["-vn", "-c:a", "libmp3lame", "-b:a", "128k"], self.args.song
            if not path.exists():
                print(f"[....] making {path.name}", flush=True)
                run(["ffmpeg", "-y", "-v", "error", "-i", str(src), *cmd, str(path)])
            print(f"[ ok ] {path.name}: {path.stat().st_size / 1e6:.1f} MB", flush=True)
            self._b64[kind] = base64.b64encode(path.read_bytes()).decode()
        return self._b64[kind]

    def song_part(self):
        return {"type": "input_audio", "input_audio": {"data": self._data("song"), "format": "mp3"}}

    def video_part(self, mode):
        return {"type": "video_url", "video_url": {
            "url": "data:video/mp4;base64," + self._data("video"), "processing": mode}}

    def ask(self, model, parts, schema, label):
        body = {
            "model": model,
            "messages": [{"role": "user", "content": parts}],
            "response_format": {"type": "json_schema",
                                "json_schema": {"name": label, "strict": True, "schema": schema}},
            "usage": {"include": True},
        }
        if any(part.get("type") == "video_url" for part in parts):
            # Vertex rejects processing ("Unknown name mediaProcessing"); AI Studio takes it,
            # and takes base64 video too, despite OpenRouter's docs saying YouTube links only.
            body["provider"] = {"only": ["google-ai-studio"], "allow_fallbacks": False}
        body["stream"] = True  # long agentic calls die silently without streaming
        request = urllib.request.Request(
            self.base.rstrip("/") + "/chat/completions", data=json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json",
                     "X-Title": "beat-sync-spike"})
        raw_path = self.args.out / f"raw-{label}-{body['messages'][0]['content'][0].get('video_url', {}).get('processing', 'audio')}.sse"
        text, usage, provider, error, started = [], None, None, None, time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=1800) as response, raw_path.open("w") as log:
                for line in response:
                    line = line.decode(errors="replace").strip()
                    if line.startswith(":"):
                        log.write(f"{time.monotonic() - started:7.1f}s {line}\n")  # keep-alive comment
                        continue
                    if not line.startswith("data:") or line == "data: [DONE]":
                        continue
                    chunk = json.loads(line[5:])
                    log.write(line[:2000] + "\n")
                    error = chunk.get("error") or error
                    provider = chunk.get("provider") or provider
                    usage = chunk.get("usage") or usage
                    for choice in chunk.get("choices", []):
                        text.append((choice.get("delta") or {}).get("content") or "")
        except urllib.error.HTTPError as http_error:
            detail = http_error.read().decode(errors="replace")[:800]
            raise SystemExit(f"OpenRouter HTTP {http_error.code} on {label}: {detail}") from None
        elapsed = round(time.monotonic() - started, 1)
        if error:
            raise SystemExit(f"OpenRouter error on {label} after {elapsed}s: {json.dumps(error)[:800]}")
        content = "".join(text).strip()
        if not content:
            raise SystemExit(f"OpenRouter stream on {label} ended after {elapsed}s with no content; see {raw_path}")
        return json.loads(content), {**(usage or {}), "provider": provider}


BACKENDS = {"google": GoogleBackend, "openrouter": OpenRouterBackend}


# ---------------------------------------------------------------- 6 pick

PICK_SCHEMA = {
    "type": "object",
    "properties": {
        "video_summary": {"type": "string"},
        "highlights": {"type": "array", "items": {
            "type": "object",
            "properties": {"start": {"type": "number"}, "end": {"type": "number"},
                           "intensity": {"type": "number"}, "description": {"type": "string"}},
            "required": ["start", "end", "intensity", "description"]}},
        "clips": {"type": "array", "items": {
            "type": "object",
            "properties": {"slot": {"type": "integer"}, "src_start": {"type": "number"},
                           "src_end": {"type": "number"}, "reason": {"type": "string"}},
            "required": ["slot", "src_start", "src_end", "reason"]}},
    },
    "required": ["video_summary", "highlights", "clips"],
}


def pick_prompt(slot_list, video_duration, transcript, beat_info, focus=None):
    lines = [
        "You are a music-video editor. Input 1 is a long source video. Input 2 is a song.",
        f"The source video is {video_duration:.1f} seconds long. The song is {beat_info['tempo_bpm']} BPM.",
        "",
        "Task:",
        "1. Watch the whole video (picture and sound) and list its strongest highlight moments:",
        "   peaks of action, emotion, reveals, motion, striking shots. Give start/end in seconds",
        "   from the start of the video and an intensity from 0 to 1.",
        "2. The song has been cut into the edit slots below (song time, seconds). For EVERY slot,",
        "   choose one moment of the source video to play during that slot.",
        "   - src_end - src_start must equal the slot duration (within 0.5 s).",
        "   - High-energy slots get high-intensity, fast-moving shots; low-energy slots get calmer shots.",
        "   - When a slot has lyrics, prefer a shot whose content or emotion matches their meaning.",
        "   - Prefer shots where the motion or a cut-worthy action lands near the start of the clip,",
        "     so the cut on the beat feels intentional.",
        "   - Do not reuse the same moment twice. The clips need not follow the video's order.",
        "   - Avoid black frames, title cards, burned-in watermarks and talking heads with no action,",
        "     unless the lyrics call for them.",
        "Timestamps are seconds as numbers (e.g. 754.5), never MM:SS strings.",
        "",
        "Edit slots (slot, song start-end, duration, energy 0-1, lyrics):",
    ]
    if focus:
        at = lines.index("Task:")
        lines[at:at] = [f"Editor's brief (overrides the generic highlight criteria): {focus}",
                        "Only use moments that fit this brief; list highlights from it alone.", ""]
    for s in slot_list:
        lines.append(f"  {s['slot']}: {s['start']:.2f}-{s['end']:.2f} ({s['duration']:.2f}s) "
                     f"energy={s['energy']:.2f} lyrics={json.dumps(s['lyrics'], ensure_ascii=False)}")
    if transcript:
        lines += ["", "Timestamped transcript of the source video's speech (seconds), for reference:"]
        lines += [f"  {t['start']:.1f}-{t['end']:.1f}: {t['text']}" for t in transcript]
    return "\n".join(lines)


# ---------------------------------------------------------------- 7 fit

def fit(slot_list, pick, video_duration):
    chosen = {c["slot"]: c for c in pick["clips"]}
    edl, used = [], []
    for s in slot_list:
        c = chosen.get(s["slot"])
        if c is None:
            edl.append({**s, "missing": True})
            continue
        src_start = max(0.0, min(float(c["src_start"]), video_duration - s["duration"]))
        src_end = src_start + s["duration"]
        overlap = [u for u in used if src_start < u[1] and src_end > u[0]]
        edl.append({"slot": s["slot"], "song_start": s["start"], "song_end": s["end"],
                    "duration": s["duration"], "src_start": round(src_start, 3),
                    "src_end": round(src_end, 3),
                    "model_length_error_s": round((c["src_end"] - c["src_start"]) - s["duration"], 2),
                    "clamped": abs(src_start - float(c["src_start"])) > 1e-3,
                    "reuses_footage": bool(overlap), "lyrics": s["lyrics"], "reason": c["reason"]})
        used.append((src_start, src_end))
    return edl


# ---------------------------------------------------------------- 8 render

def render(edl, video, song, video_info, out, size, fps, mode):
    width, height = (map(int, size.split("x")) if size else (video_info["width"], video_info["height"]))
    clip_dir = out / f"clips-{mode}"
    clip_dir.mkdir(exist_ok=True)
    vf = (f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
          f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps}")
    listing = []
    for clip in edl:
        if clip.get("missing"):
            raise SystemExit(f"Slot {clip['slot']} has no clip; rerun pick or edit edl-{mode}.json")
        # Frame counts from absolute song time, so rounding never drifts off the beat.
        frames = round(clip["song_end"] * fps) - round(clip["song_start"] * fps)
        path = clip_dir / f"{clip['slot']:03d}.mp4"
        run(["ffmpeg", "-y", "-v", "error", "-ss", f"{clip['src_start']:.3f}", "-i", str(video),
             "-frames:v", str(frames), "-vf", vf, "-an", "-c:v", "libx264", "-preset", "veryfast",
             "-crf", "20", "-pix_fmt", "yuv420p", str(path)])
        listing.append(f"file '{path.resolve()}'")
    concat = out / f"concat-{mode}.txt"
    concat.write_text("\n".join(listing) + "\n")
    target = out / f"edit-{mode}.mp4"
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(concat),
         "-i", str(song), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
         "-shortest", str(target)])
    return target


# ---------------------------------------------------------------- main

def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--song", type=Path, required=True)
    p.add_argument("--video", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--provider", choices=list(BACKENDS), default="google",
                   help="google: Gemini API direct; openrouter: OPENROUTER_API_KEY, video sent as a proxy")
    p.add_argument("--model", default=None,
                   help="default gemini-3.8-flash (google) / google/gemini-3.8-flash (openrouter)")
    p.add_argument("--lyrics-model", default=None, help="defaults to --model")
    p.add_argument("--lyrics", choices=["gemini", "stt", "none"], default="gemini")
    p.add_argument("--lyrics-file", type=Path, help="use these lyrics; overrides --lyrics")
    p.add_argument("--song-vocals", type=Path, help="vocal stem to send to STT instead of the mix")
    p.add_argument("--video-transcript", default="none",
                   help="'none', 'stt' (VoiceStudio on the video's audio) or a path to a transcript json")
    p.add_argument("--stt-url", default="http://127.0.0.1:3900")
    p.add_argument("--stt-model", default="faster-whisper")
    p.add_argument("--processing", choices=["static", "agentic", "both"], default="static",
                   help="'both' runs the static and agentic picks in parallel and renders each")
    p.add_argument("--fps", type=float, default=1.0, help="static mode sampling rate, (0, 24]")
    p.add_argument("--resolution", choices=["low", "medium", "high", "ultra_high"], default="low")
    p.add_argument("--layers", default="frames,audio", help="static content layers: frames,audio,transcript")
    p.add_argument("--proxy-height", type=int, default=360, help="openrouter: proxy video short side")
    p.add_argument("--beats-per-bar", type=int, default=4)
    p.add_argument("--min-slot", type=float, default=1.5)
    p.add_argument("--max-slot", type=float, default=6.0)
    p.add_argument("--target-slot", type=float, default=3.0)
    p.add_argument("--size", help="WxH of the render, e.g. 1080x1920; default = source size")
    p.add_argument("--render-fps", type=int, default=30)
    p.add_argument("--no-render", action="store_true")
    p.add_argument("--focus", help="what the edit should show, e.g. 'the fight between the two girls'")
    args = p.parse_args()
    args.model = args.model or {"google": "gemini-3.8-flash", "openrouter": "google/gemini-3.8-flash"}[args.provider]

    for path in (args.song, args.video):
        if not path.is_file():
            raise SystemExit(f"Missing input: {path}")
    song_mime = AUDIO_MIME.get(args.song.suffix.lower())
    video_mime = VIDEO_MIME.get(args.video.suffix.lower())
    if not song_mime or not video_mime:
        raise SystemExit("Unsupported extension; convert the song to mp3/wav and the video to mp4")
    args.out.mkdir(parents=True, exist_ok=True)
    report = {"started_at": datetime.now(timezone.utc).isoformat(), "args": {
        k: str(v) for k, v in vars(args).items()}}
    wall = time.monotonic()

    info = cached(args.out, "probe.json", lambda: {"song": probe(args.song), "video": probe(args.video)})
    song_s, video_s = info["song"]["duration_s"], info["video"]["duration_s"]
    print(f"song {song_s:.1f}s, video {video_s:.1f}s ({video_s / 60:.1f} min)", flush=True)
    beat_info = cached(args.out, "beats.json", lambda: beats(args.song, args.beats_per_bar))
    print(f"tempo {beat_info['tempo_bpm']} BPM, {len(beat_info['bar_times'])} bars", flush=True)

    modes = ["static", "agentic"] if args.processing == "both" else [args.processing]
    needs_gemini = any(not (args.out / f"pick-{m}.json").exists() for m in modes) or (
        args.lyrics == "gemini" and not args.lyrics_file and not (args.out / "lyrics.json").exists())
    backend = BACKENDS[args.provider](args, song_mime, video_mime) if needs_gemini else None

    def build_lyrics():
        if args.lyrics_file:
            return {"source": str(args.lyrics_file), "lines": lines_from(json.loads(args.lyrics_file.read_text()))}
        if args.lyrics == "none":
            return {"source": "none", "lines": []}
        if args.lyrics == "stt":
            wav = to_wav(args.song_vocals or args.song, args.out / "song-16k.wav")
            body = voicestudio_stt(wav, args.stt_url, args.stt_model)
            (args.out / "lyrics-stt-raw.json").write_text(json.dumps(body, ensure_ascii=False, indent=2))
            return {"source": "voicestudio", "language": body.get("language"), "lines": lines_from(body)}
        return gemini_lyrics(backend, args.lyrics_model or args.model)

    lyrics = cached(args.out, "lyrics.json", build_lyrics)
    print(f"lyrics: {len(lyrics['lines'])} lines from {lyrics['source']}", flush=True)

    slot_list = cached(args.out, "slots.json", lambda: slots(
        beat_info, lyrics["lines"], song_s, args.min_slot, args.max_slot, args.target_slot))
    print(f"slots: {len(slot_list)}", flush=True)

    def build_transcript():
        if args.video_transcript == "none":
            return {"lines": []}
        if args.video_transcript == "stt":
            wav = to_wav(args.video, args.out / "video-16k.wav")
            return {"source": "voicestudio", "lines": lines_from(voicestudio_stt(wav, args.stt_url, args.stt_model))}
        return {"source": args.video_transcript,
                "lines": lines_from(json.loads(Path(args.video_transcript).read_text()))}

    transcript = cached(args.out, "video-transcript.json", build_transcript)

    def build_pick(mode):
        parts = [backend.video_part(mode), backend.song_part(),
                 {"type": "text", "text": pick_prompt(slot_list, video_s, transcript["lines"], beat_info, args.focus)}]
        started = time.monotonic()
        body, usage = backend.ask(args.model, parts, PICK_SCHEMA, "pick")
        return {**body, "provider": backend.name, "model": args.model, "processing": mode,
                "elapsed_s": round(time.monotonic() - started, 1), "usage": usage}

    if backend:  # upload / encode once before the picks run side by side
        backend.prepare()
    with ThreadPoolExecutor(max_workers=len(modes)) as pool:
        picks = dict(zip(modes, pool.map(
            lambda m: cached(args.out, f"pick-{m}.json", lambda: build_pick(m)), modes)))

    results = {}
    for mode, pick in picks.items():
        print(f"pick {mode}: {len(pick['clips'])} clips, {len(pick['highlights'])} highlights, "
              f"{pick.get('elapsed_s')}s, tokens={pick.get('usage', {}).get('total_tokens')}", flush=True)
        edl = fit(slot_list, pick, video_s)
        (args.out / f"edl-{mode}.json").write_text(json.dumps(edl, ensure_ascii=False, indent=2) + "\n")
        target = None
        if not args.no_render:
            print(f"[....] rendering {mode}", flush=True)
            target = render(edl, args.video, args.song, info["video"], args.out, args.size,
                            args.render_fps, mode)
            print(f"[done] {target}", flush=True)
        errors = [abs(c["model_length_error_s"]) for c in edl if "model_length_error_s" in c]
        results[mode] = {
            "clips_missing": sum(1 for c in edl if c.get("missing")),
            "clips_clamped": sum(1 for c in edl if c.get("clamped")),
            "clips_reusing_footage": sum(1 for c in edl if c.get("reuses_footage")),
            "model_length_error_s": {"max": max(errors, default=None),
                                     "mean": round(sum(errors) / len(errors), 2) if errors else None},
            "pick_elapsed_s": pick.get("elapsed_s"), "pick_usage": pick.get("usage"),
            "render": str(target) if target else None,
        }

    report.update({
        "wall_s": round(time.monotonic() - wall, 1),
        "video_minutes": round(video_s / 60, 1), "song_s": round(song_s, 1),
        "tempo_bpm": beat_info["tempo_bpm"], "slots": len(slot_list),
        "lyrics_source": lyrics["source"], "lyrics_lines": len(lyrics["lines"]),
        "lyrics_usage": lyrics.get("usage"), "modes": results,
    })
    (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    for mode, r in results.items():
        print(mode, json.dumps({k: r[k] for k in ("clips_missing", "clips_clamped", "clips_reusing_footage",
                                                  "model_length_error_s", "pick_elapsed_s")}))

if __name__ == "__main__":
    main()
