"""Local-only director console. Run with python3 studio/app.py."""
import argparse
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import urlopen

if __package__:
    from .director import LOCK, change, check, length, number, propose, read, save, snapshot, validate
    from .render import probe, render
    from .media import build_context
else:
    from director import LOCK, change, check, length, number, propose, read, save, snapshot, validate
    from render import probe, render
    from media import build_context

HERE = Path(__file__).resolve().parent
PROJECTS = HERE / "projects"
EXT = {"mp4", "mov", "m4v", "webm", "mkv", "avi", "wav", "mp3", "m4a", "flac", "aac", "ogg"}
CLIPPER = "http://127.0.0.1:8080"
BUSY = threading.BoundedSemaphore(2)
PLAN = threading.BoundedSemaphore(1)
FLAGS = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe",
         "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,wav,mp3,aac,flac,ogg"]


def project(name):
    check(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}", name), "Use a project name with letters, numbers, - or _.")
    root = PROJECTS / name
    for folder in ("media", "cache", "exports"):
        (root / folder).mkdir(exist_ok=True, parents=True)
    return root


def encode(args, path):
    temp = path.with_name(uuid.uuid4().hex + path.suffix)
    try:
        p = subprocess.run([*FLAGS, *map(str, args), str(temp)], capture_output=True)
        check(not p.returncode and temp.is_file(), "Could not decode this file. Try an SDR H.264 MP4 or WAV.")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def import_file(root, name, stream, size):
    ext = name.split(".")[-1].lower()
    check(ext in EXT, "Choose an MP4, MOV, WebM, MKV, AVI or common audio file.")
    check(0 < size <= 32 * 1024**3, "Use a non-empty file up to 32 GiB.")
    src = "media/" + uuid.uuid4().hex + "." + ext
    path = root / src
    try:
        with path.open("xb") as out:
            remaining = size
            while remaining:
                data = stream.read(min(remaining, 1024**2))
                check(data, "Upload interrupted.")
                out.write(data)
                remaining -= len(data)
        meta = probe(path)
        check(not meta.get("hdr"), "Convert HDR to Rec.709 SDR first to preserve the intended look.")
        check(meta["duration"] > 0, "No playable media found.")
        item = dict(meta, name=name[:220], src=src, preview=src)
        # Make a browser copy only when needed. The original is always used for export.
        if meta["width"] and (ext != "mp4" or meta["codec"] != "h264" or meta["width"] > 1920
                              or meta["height"] > 1920):
            item["preview"] = proxy(root, item)
        elif not meta["width"] and ext not in {"wav", "mp3", "m4a"}:
            item["preview"] = proxy(root, item)
        with LOCK:
            state = read(root)
            state["assets"].append(item)
            save(root, state)
            return snapshot(state)
    except Exception:
        path.unlink(missing_ok=True)
        raise


def proxy(root, a):
    path = root / a["src"]
    dest = root / "cache" / (path.stem + (".mp4" if a["width"] else ".m4a"))
    if not dest.exists():
        video = ["-map", "0:V:0", "-vf",
                 "scale=w='min(iw,1280)':h='min(ih,1280)':force_original_aspect_ratio=decrease:force_divisible_by=2",
                 "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30", "-pix_fmt", "yuv420p"]
        encode(["-i", path, *(video if a["width"] else ["-vn"]), "-map", "0:a:0?", "-c:a", "aac",
                "-ac", "2", "-movflags", "+faststart"], dest)
    return "cache/" + dest.name


def frame(root, a, seconds):
    path = root / a["src"]
    t = max(0, min(seconds, a["duration"] - 1 / max(a["fps"], 1)))
    dest = root / "cache" / f"{path.stem}-{t:.3f}.jpg"
    if not dest.exists():
        encode(["-ss", t, "-i", path, "-map", "0:V:0", "-frames:v", "1", "-vf",
                "scale=768:512:force_original_aspect_ratio=decrease", "-q:v", "3"], dest)
    return dest


def samples(root, state, playhead):
    assets = {a["src"]: a for a in state["assets"]}
    cut = state["cut"]
    total = length(cut)
    result = []
    for t in sorted({round(total * (i + .5) / 5, 3) for i in range(5)} | {playhead}):
        off = 0
        for s in cut["shots"]:
            off += s["end"] - s["start"]
            if t < off or s is cut["shots"][-1]:
                result.append((t, frame(root, assets[s["src"]], s["end"] + t - off)))
                break
    return result


def youtube(root, q):
    check(q.get("authorized") is True, "Confirm that you have permission to use this clip.")
    params = dict(url=q["url"], start=q["start"], end=q["end"], format="video")
    try:
        with urlopen(CLIPPER + "/health", timeout=4) as res:
            check(json.load(res).get("app") == "reelshit", "Start the local Reelshit server on port 8080.")
        with urlopen(CLIPPER + "/api/cut?" + urlencode(params), timeout=300) as res:
            return import_file(root, f"Clip {q['start']}-{q['end']}.mp4", res, int(res.headers["content-length"]))
    except HTTPError as exc:
        raise ValueError(exc.read(500).decode("utf-8", "replace")) from exc
    except (URLError, TimeoutError) as exc:
        raise ValueError("Local clipper unavailable. Start npm start or import a local file.") from exc


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Avoid logging media names or directions.

    def send(self, data, status=200):
        body = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        extra = "script-src 'unsafe-inline'; " if urlsplit(self.path).path == "/guide" else ""
        self.send_header("Content-Security-Policy", extra + "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()

    def stream(self, path, attachment=False):
        size = path.stat().st_size
        start, end = 0, size - 1
        value = self.headers.get("Range")
        if value:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", value)
            if match:
                a, b = match.groups()
                start = int(a) if a else max(size - int(b or 0), 0)
                if a and b:
                    end = min(end, int(b))
            if not match or not 0 <= start <= end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
        self.send_response(206 if value else 200)
        if value:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        if attachment:
            self.send_header("Content-Disposition", f'attachment; filename="{path.name}"')
        remaining = end - start + 1
        self.send_header("Content-Length", str(remaining))
        self.end_headers()
        if self.command == "HEAD":
            return
        with path.open("rb") as f:
            f.seek(start)
            while remaining:
                chunk = f.read(min(remaining, 256 * 1024))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def route(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if (self.headers.get("Host") != host or self.headers.get("Origin", "http://" + host) != "http://" + host
                or self.headers.get("Sec-Fetch-Site") == "cross-site" and self.command == "POST"):
            return self.send({"error": "Local access only."}, 403)
        url = urlsplit(self.path)
        op = url.path[1:]
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        root = project(query.get("p", "first-cut"))
        if self.command != "POST":
            if op in ("", "studio.js", "studio.css"):
                return self.stream(HERE / (op or "index.html"))
            if op == "guide":
                return self.stream(HERE.parent / "docs" / "director-guide.html")
            if op == "favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            if op == "state":
                return self.send(dict(**snapshot(read(root)), codex=bool(shutil.which("codex")),
                                      projects=sorted(p.name for p in PROJECTS.iterdir() if p.is_dir())))
            if op == "frame":
                asset = next((a for a in read(root)["assets"] if a["src"] == query["src"]), None)
                check(asset and asset["width"], "Unknown video.")
                t = number(float(query.get("t", 0)), 0, asset["duration"] + .001, "Frame time")
                with BUSY:
                    return self.stream(frame(root, asset, t))
            if re.fullmatch(r"(media|cache|exports)/[\w.-]+\.[a-z0-9]+", op):
                return self.stream(root / op, "download" in query)
            return self.send({"error": "Not found"}, 404)

        check(self.headers.get("X-Reelshit") == "studio", "Use the local editor.")
        size = int(self.headers.get("Content-Length", 0))
        if op == "import":
            with BUSY:
                return self.send(import_file(root, query["name"], self.rfile, size))
        check(0 < size < 2_000_000, "Invalid request size.")
        q = json.loads(self.rfile.read(size))
        check(isinstance(q, dict), "Expected a JSON object.")
        if op in ("save", "undo", "redo"):
            return self.send(change(root, op, q))
        if op == "youtube":
            with BUSY:
                return self.send(youtube(root, q))
        state = read(root)
        if op in ("proxy", "context"):
            item = next((a for a in state["assets"] if a["src"] == q["src"]), None)
            check(item, "Unknown asset.")
            if op == "context":
                with BUSY:
                    folder = build_context(root / item["src"], root, 12, False)
                    name = folder.name + ".jpg"
                    shutil.copyfile(folder / "contact-sheet.jpg", root / "cache" / name)
                    return self.send({"src": "cache/" + name, "folder": "context/" + folder.name})
            with BUSY:
                preview = proxy(root, item)
            with LOCK:
                state = read(root)
                for a in state["assets"]:
                    if a["src"] == item["src"]:
                        a["preview"] = preview
                save(root, state)
            return self.send(snapshot(state))
        if op == "propose":
            t = number(q["time"], 0, length(state["cut"]) + .001, "Playhead")
            check(PLAN.acquire(blocking=False), "Codex is already working on a direction.")
            try:
                images = samples(root, state, t) if q.get("frames") else []
                return self.send(propose(root, q, images))
            finally:
                PLAN.release()
        if op == "render":
            cut = validate(q["cut"], state["assets"])
            proof = q["proof"] is True
            total = length(cut)
            check(total > 0, "Add a shot first.")
            start = number(q["start"], 0, total, "In") if proof else 0
            end = number(q["end"], start, total + .001, "Out") if proof else total
            check(end - start >= 1 / cut["fps"] - 1e-6, "Select at least one frame.")
            kind = "proof" if proof else "master"
            dest = root / "exports" / f"{kind}-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}.mp4"
            with BUSY:
                render(cut, root, dest, start=start, end=min(total, end), preview=proof)
            return self.send({"src": "exports/" + dest.name})
        return self.send({"error": "Unknown action."}, 404)

    def do_GET(self):
        try:
            self.route()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (ValueError, KeyError, TypeError, RuntimeError, OSError, OverflowError, subprocess.SubprocessError) as exc:
            self.send({"error": str(exc)[:1000]}, 400)

    do_POST = do_HEAD = do_GET


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--no-clipper", action="store_true")
    args = parser.parse_args()
    for binary in ("ffmpeg", "ffprobe"):
        if not shutil.which(binary):
            sys.exit(f"Install {binary} first (brew install ffmpeg).")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    child = None
    if not args.no_clipper and shutil.which("node"):
        try:
            with urlopen(CLIPPER + "/health", timeout=1):
                pass
        except HTTPError:
            print("Port 8080 already occupied. Check your local clipper.")
        except URLError:
            child = subprocess.Popen(["node", "server.js"], cwd=HERE.parent,
                                     env={**os.environ, "HOST": "127.0.0.1", "PORT": "8080"})
    address = f"http://127.0.0.1:{server.server_port}/"
    print("Director Studio  " + address, flush=True)
    try:
        if not args.no_open:
            webbrowser.open(address)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if child:
            child.terminate()
            child.wait()


if __name__ == "__main__":
    main()
