"""Build a local review folder from an original you own or have permission to edit."""

import argparse
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
import uuid

if __package__:
    from .render import LOCAL, _run, probe
else:
    from render import LOCAL, _run, probe


PROJECTS = Path(__file__).resolve().parent / "projects"
ENTRIES = ("format=format_name,duration,size,start_time,bit_rate:"
           "stream=index,codec_name,codec_type,width,height,duration,start_time,sample_rate,"
           "channels,channel_layout,color_space,color_transfer,color_primaries,avg_frame_rate,"
           "r_frame_rate,pix_fmt,sample_aspect_ratio:stream_tags=language:stream_side_data=rotation")


def sample(path, when, dest):
    # Seek to each interval independently instead of decoding a feature-length
    # source from its first frame. showinfo reports PTS relative to that seek.
    seek = when
    while True:
        # A late seek can miss the last frame. In that case rewind a little,
        # writing through to the last frame instead of returning an earlier one.
        limit = ["-frames:v", "1"] if seek == when else ["-fps_mode", "passthrough"]
        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", *LOCAL, "-ss", f"{seek:.6f}",
             "-i", str(path), "-map", "0:V:0", "-vf", "showinfo", *limit,
             "-map_metadata", "-1", "-q:v", "2", "-update", "1", str(dest)],
            capture_output=True, encoding="utf-8", errors="replace")
        if proc.returncode and (not seek or "Nothing was written" not in proc.stderr):
            raise RuntimeError(proc.stderr[-1000:])
        pts = re.findall(r"Parsed_showinfo[^\n]*?pts_time:\s*([0-9.eE+-]+)", proc.stderr)
        if pts and dest.is_file():
            return round(seek + float(pts[0 if seek == when else -1]), 6)
        if not seek or dest.exists():
            raise RuntimeError(f"No frame decoded near {when:.3f}s")
        seek = max(0, seek - max(.25, when - seek))


def contact_sheet(folder, frames, meta):
    """Tile in time order. Minimal FFmpeg builds may omit the drawtext filter."""
    width, height = (360, 204) if meta["width"] > meta["height"] else (216, 308)
    columns = min(6, math.ceil(math.sqrt(len(frames))))
    rows = math.ceil(len(frames) / columns)
    base = (f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={width}:{height+32}:(ow-iw)/2:({height}-ih)/2:color=0x17191d,"
            f"tile={columns}x{rows}:padding=8:margin=8:color=0x0c0d10")
    # Some portable FFmpeg builds include drawtext without a fontconfig setup.
    font = ""
    for name in ("/System/Library/Fonts/Monaco.ttf", "C:/Windows/Fonts/consola.ttf",
                 "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"):
        if Path(name).is_file():
            font = "fontfile='" + name.replace(":", "\\:") + "':"
            break
    labels = []
    for i, entry in enumerate(frames):
        x = 16 + i % columns * (width + 8)
        y = 16 + i // columns * (height + 40) + height
        labels.append(f"drawtext={font}text='{i+1:02d}    {entry['time']:.3f} s':x={x}:y={y}"
                      ":fontsize=16:fontcolor=white")
    args = ["ffmpeg", "-nostdin", "-v", "error", "-y", "-start_number", "1",
            "-i", str(folder / "frames" / "%03d.jpg"), "-frames:v", "1", "-vf"]
    end = ["-q:v", "2", "-update", "1", str(folder / "contact-sheet.jpg")]
    try:
        _run([*args, ",".join([base, *labels]), *end])
    except RuntimeError:
        _run([*args, base, *end])
    if not (folder / "contact-sheet.jpg").is_file():
        raise RuntimeError("Could not assemble the contact sheet")


def build_context(path, root, samples=12, audio=False):
    """Create a unique review folder without registering or altering a cut."""
    path = Path(path).resolve()
    if not path.is_file() or not 1 <= samples <= 64:
        raise ValueError("Choose a local file and between 1 and 64 samples.")
    meta = probe(path)
    if not meta["width"]:
        raise ValueError("Choose a file with video.")
    if meta["hdr"]:
        raise ValueError("Use a Rec.709 SDR copy for accurate JPEG previews.")
    if audio and not meta["audio"]:
        raise ValueError("This video is silent. Omit --audio to collect its frames.")
    # Include technical details without exporting absolute paths or camera GPS tags.
    info = json.loads(_run(["ffprobe", "-v", "error", *LOCAL, "-show_entries", ENTRIES,
                            "-of", "json", str(path)], 30))
    parent = Path(root) / "context"
    parent.mkdir(exist_ok=True, parents=True)
    stem = re.sub(r"[^\w-]+", "-", path.stem)[:40] or "video"
    target = parent / f"{stem}-{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory(dir=parent) as tmp:
        folder = Path(tmp) / "review"
        (folder / "frames").mkdir(parents=True)
        frames = []
        for i in range(samples):
            when = round(meta["duration"] * (i + .5) / samples, 6)
            file = f"frames/{i+1:03d}.jpg"
            actual = sample(path, when, folder / file)
            frames.append(dict(file=file, requested=when, time=actual))
        contact_sheet(folder, frames, meta)
        if audio:
            _run(["ffmpeg", "-nostdin", "-v", "error", *LOCAL, "-i", str(path), "-map", "0:a:0",
                  "-map_metadata", "-1", "-c:a", "pcm_s24le", "-rf64", "auto", str(folder / "audio.wav")])
        data = dict(source=path.name, summary=meta, ffprobe=info, time_unit="seconds",
                    frames=frames, sheet="contact-sheet.jpg", audio="audio.wav" if audio else None)
        (folder / "context.json").write_text(json.dumps(data, ensure_ascii=False, indent=2),
                                             encoding="utf-8")
        folder.rename(target)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Local SDR video file")
    parser.add_argument("--project", default="first-cut", help="Studio project folder under studio/projects")
    parser.add_argument("--samples", type=int, default=12, help="1 to 64 evenly spaced frame samples")
    parser.add_argument("--audio", action="store_true",
                        help="Also extract the first audio track as full-length 24-bit PCM WAV")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}", args.project):
        parser.error("Use a project name with letters, numbers, - or _.")
    try:
        print(build_context(args.input, PROJECTS / args.project, args.samples, args.audio))
    except (OSError, ValueError, RuntimeError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
