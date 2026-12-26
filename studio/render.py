"""Render a validated Reelshit timeline from local originals, in one encode."""

import json
import math
import subprocess
import tempfile
from fractions import Fraction
from functools import lru_cache
from pathlib import Path


RATE = 48_000
# A mislabeled upload must not turn probing or exporting into a playlist fetch.
LOCAL = ["-protocol_whitelist", "file", "-format_whitelist",
         "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,asf,"
         "mp3,wav,aiff,aac,ogg,flac,caf,ac3,opus"]


def _run(args, timeout=None):
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True,
                                encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeError(f"Could not run {args[0]}: {exc}") from exc
    if result.returncode:
        raise RuntimeError(result.stderr.strip()[-1600:] or f"{args[0]} failed")
    return result.stdout


def _ratio(value):
    try:
        return float(Fraction(str(value).replace(":", "/")))
    except (ValueError, ZeroDivisionError):
        return 0.0


def probe(path):
    """Read display dimensions, duration in seconds and usable stream types."""
    info = json.loads(_run(["ffprobe", "-v", "error", *LOCAL, "-of", "json",
                            "-show_streams", "-show_format", str(Path(path).resolve())], 30))
    streams = info.get("streams", [])
    video = next((s for s in streams if s["codec_type"] == "video"
                  and not s.get("disposition", {}).get("attached_pic")
                  and not s.get("disposition", {}).get("timed_thumbnails")), {})
    audio = any(s["codec_type"] == "audio" for s in streams)
    duration = _ratio(video.get("duration")) or _ratio(info["format"].get("duration"))
    if duration <= 0 or not (video or audio):
        raise ValueError(f"No playable media with a known duration in {Path(path).name}")
    width = round(video.get("width", 0) * (_ratio(video.get("sample_aspect_ratio")) or 1))
    height = video.get("height", 0)
    if any(abs(item.get("rotation", 0)) % 180 == 90 for item in video.get("side_data_list", [])):
        width, height = height, width
    return dict(width=width, height=height, duration=duration, audio=audio,
                fps=_ratio(video.get("avg_frame_rate")) or _ratio(video.get("r_frame_rate")),
                codec=video.get("codec_name", ""), matrix=video.get("color_space"),
                hdr=video.get("color_transfer") in {"smpte2084", "arib-std-b67"})


# W3C CSS filters work in sRGB. Use their RGB matrices so the live browser
# look and the export stay close, even for a shot with highly saturated colors.
def _matrix(rows, amount=1.0):
    channels = []
    for i, row in enumerate(rows):
        weights = [amount * value + (1 - amount) * (i == j) for j, value in enumerate(row)]
        channels.append(":".join(f"{w:.7f}" for w in weights))
    return "colorchannelmixer=" + ":0:".join(channels)


def _contrast(value):
    expr = f"'(val-maxval/2)*{value}+maxval/2'"
    return f"lutrgb=r={expr}:g={expr}:b={expr}"


GRAY = [[.213, .715, .072]] * 3
SEPIA = [[.393, .769, .189], [.349, .686, .168], [.272, .534, .131]]
HUE_MINUS_8 = [[1.021985, .106467, -.128452], [-.017829, .977742, .040087],
               [.111602, -.092550, .980948]]
LOOKS = {
    "natural": [],
    "cinema": [_contrast(1.10), _matrix(GRAY, .18), _matrix(SEPIA, .08)],
    "mono": [_matrix(GRAY), _contrast(1.08)],
    "warm": [_matrix(SEPIA, .24), _matrix(GRAY, -.14)],
    "cool": [_matrix(GRAY, .14), _contrast(1.04), _matrix(HUE_MINUS_8)],
}


def _picture(shot, meta, width, height, fps, offset, frames, preview):
    if not meta["width"]:
        raise ValueError(f"{shot['src']} has no picture")
    if meta["hdr"]:
        raise ValueError("Convert HDR footage to SDR Rec.709 before grading or exporting.")
    zoom = float(shot.get("zoom", 1))
    x, y = float(shot.get("x", .5)), float(shot.get("y", .5))
    # Crop BEFORE resizing. FFmpeg auto-rotates phone footage on decode.
    crop = (f"crop=w='min(iw,ih*{width}/{height}/sar)/{zoom}'"
            f":h='min(ih,iw*{height}/{width}*sar)/{zoom}'"
            f":x='(iw-ow)*{x}':y='(ih-oh)*{y}':exact=1")
    scaler = f"scale={width}:{height}:flags=" + ("bicubic" if preview else "lanczos+accurate_rnd")
    if not meta["matrix"] and max(meta["width"], meta["height"]) >= 1280:
        scaler += ":in_color_matrix=bt709"
    look = LOOKS[shot.get("look", "natural")]
    # Seek timestamps are quantized to the demuxer's time base. Tolerate half
    # a millisecond so a frame on the boundary isn't held back an entire frame.
    filters = ["settb=AVTB", f"setpts=PTS-{offset + .00051:.8f}/TB",
               f"fps={fps}:start_time=0:round=up:eof_action=pass",
               "tpad=stop_mode=clone:stop_duration=1", f"trim=end_frame={frames}", crop]
    if look:
        filters += [scaler, "format=gbrp16le", *look, "scale=out_color_matrix=bt709:out_range=tv"]
    else:
        filters.append(scaler + ":out_color_matrix=bt709:out_range=tv")
    return ",".join([*filters, "format=yuv420p", "setsar=1"])


def _sound(index, clip, meta, offset, samples, cue_offset=None, delay=0):
    if not meta["audio"]:
        return f"anullsrc=r={RATE}:cl=stereo,atrim=end_sample={samples}"
    filters = [f"[{index}:a:0]aresample={RATE}:async=1:first_pts=0",
               "aformat=sample_fmts=fltp:channel_layouts=stereo",
               f"atrim=start_sample={round(offset * RATE)}", "asetpts=N/SR/TB",
               f"apad=whole_len={samples}", f"atrim=end_sample={samples}",
               f"volume={float(clip.get('volume', 1))}"]
    if cue_offset is not None:
        length = round((clip["end"] - clip["start"]) * RATE)
        fade = min(round(clip.get("fade", 0) * RATE), length // 2)
        # Evaluate fades against the full cue clock, even in a partial preview.
        if fade > 0:
            filters += [f"asetpts=PTS+{round(cue_offset * RATE)}",
                        f"afade=t=in:ss=0:ns={fade}", f"afade=t=out:ss={length-fade}:ns={fade}",
                        "asetpts=N/SR/TB"]
        if delay:
            filters.append(f"adelay={delay}S:all=1")
    return ",".join(filters)


def render(project, root, out, start=0, end=None, preview=False):
    """Export [start, end) in timeline seconds, seeking only intersecting media.

    The caller validates the project. Publish atomically so a failed rerender
    cannot replace an approved export or be served as a partial MP4.
    """
    root, out = Path(root).resolve(), Path(out).resolve()
    shots = project["shots"]
    total = sum(s["end"] - s["start"] for s in shots)
    end = total if end is None else end
    if not (0 <= start < end <= total + .000001):
        raise ValueError("Choose a non-empty range inside the timeline")
    end = min(total, end)
    width, height, fps = int(project["width"]), int(project["height"]), float(project["fps"])
    if preview:
        factor = min(1, 960 / max(width, height))
        width, height = (max(2, 2 * round(side * factor / 2)) for side in (width, height))
    inputs, graph, picture, sound, cues = [], [], [], [], []
    read = lru_cache(None)(probe)

    def add_input(clip, at, duration, audio_only=False):
        path = (root / clip["src"]).resolve()
        if not path.is_relative_to(root) or path == out:
            raise ValueError("Invalid media path")
        meta = read(path)
        if audio_only and not meta["audio"]:
            raise ValueError(f"{path.name} has no audio")
        # Keep a little pre-roll so a seek between two frames can display the
        # frame already on screen. Do not decode the whole source for a review.
        offset = min(.25, at)
        inputs.extend(["-ss", f"{at-offset:.8f}", "-t", f"{duration+offset:.8f}",
                       *LOCAL, "-threads", "2", "-i", str(path)])
        return meta, offset

    def frame_number(time):
        return math.floor((time - start) * fps + .5 + 1e-8)

    cursor = 0
    for shot in shots:
        tail = cursor + (shot["end"] - shot["start"])
        left, right = max(cursor, start), min(tail, end)
        duration = right - left
        if duration > .000001:
            index = len(sound)
            meta, offset = add_input(shot, shot["start"] + (left - cursor), duration)
            # Round cumulative boundaries, never individual durations. Otherwise
            # a run of sub-frame cuts drifts away from the audio track.
            frames = frame_number(right) - frame_number(left)
            samples = round((right - start) * RATE) - round((left - start) * RATE)
            if frames > 0:
                vf = _picture(shot, meta, width, height, fps, offset, frames, preview)
                picture.append(f"[v{index}]")
                graph.append(f"[{index}:V:0]{vf}{picture[-1]}")
            sound.append(f"[a{index}]")
            graph.append(_sound(index, shot, meta, offset, samples) + sound[-1])
        cursor = tail
    if not picture:
        raise ValueError("Select at least one frame to render")
    # concat cannot infer a single-frame shot's duration. Rebuild the clock
    # from the known frame counts to preserve flashes and one-frame inserts.
    graph += ["".join(picture) + f"concat=n={len(picture)}:v=1:a=0,setpts=N/({fps}*TB)[v]",
              "".join(sound) + f"concat=n={len(sound)}:v=0:a=1[base]"]

    for cue in project.get("cues", []):
        left = max(start, cue["at"])
        right = min(end, cue["at"] + cue["end"] - cue["start"])
        if right - left <= .000001:
            continue
        index = len(sound) + len(cues)
        elapsed = left - cue["at"]
        meta, offset = add_input(cue, cue["start"] + elapsed, right - left, audio_only=True)
        filters = _sound(index, cue, meta, offset, round((right - left) * RATE),
                         elapsed, round((left - start) * RATE))
        cues.append(f"[cue{index}]")
        graph.append(filters + cues[-1])

    mix = f"amix=inputs={1+len(cues)}:duration=first:normalize=0," if cues else ""
    graph.append("[base]" + "".join(cues) + mix + "alimiter=limit=0.95:level=0:latency=1[a]")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        script = Path(tmp, "filters.txt")
        script.write_text(";\n".join(graph), encoding="ascii")
        target = Path(tmp, "video.mp4")
        options = ["-map", "[v]", "-map", "[a]", "-map_metadata", "-1", "-map_chapters", "-1",
                   "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", str(fps),
                   "-preset", "veryfast" if preview else "medium", "-crf", "21" if preview else "16",
                   "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                   "-c:a", "aac", "-b:a", "160k" if preview else "256k",
                   "-movflags", "+faststart", str(target)]
        command = ["ffmpeg", "-v", "error", "-nostdin", *inputs]
        try:
            _run([*command, "-/filter_complex", str(script), *options])
        except RuntimeError as exc:
            if "Unrecognized option '/filter_complex'" not in str(exc):
                raise
            _run([*command, "-filter_complex_script", str(script), *options])
        result = probe(target)
        if not result["width"] or abs(result["duration"] * fps - frame_number(end)) > .5:
            raise RuntimeError("Could not decode every frame of the selected range")
        target.replace(out)
    return out
