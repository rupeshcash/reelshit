# Reelshit

Direct an edit in plain language, review it in the browser and export only when it works. Everything runs on your machine except requests you choose to send to Codex or YouTube.

- [Director Studio](studio/README.md) edits local video, takes directions via the optional Codex CLI and renders with FFmpeg.
- [Director’s field guide](docs/director-guide.html) is a standalone interactive HTML file. Open it in a browser or click **Field guide** in Studio. It includes a storyboard, prompt builder and comparison of 11 tools.
- [Clipper](public/index.html) takes a local file or permitted YouTube link and returns MP4, MP3, GIF or JPG.

## Start on a Mac

With [Homebrew](https://brew.sh/) and Git installed, run these commands from Terminal. Skip the first two if you already have this branch checked out.

```sh
git clone --branch feature/director-studio https://github.com/rupeshcash/reelshit.git
cd reelshit
brew install python ffmpeg node
python3 -m venv work/clip-tools
work/clip-tools/bin/python -m pip install -U 'yt-dlp[default]'
python3 studio/app.py
```

Studio opens at [127.0.0.1:8787](http://127.0.0.1:8787/). The launcher starts the [clipper](http://127.0.0.1:8080/) alongside it when Node is installed. Stop both with Ctrl+C. For subsequent sessions, double-click **Start Studio.command** or run the last command again.

For **Ask Codex**, install the [Codex CLI](https://developers.openai.com/codex/cli/) and run `codex login` with ChatGPT. Restart Studio after installing. With the CLI already installed, check `codex login status`. Account usage limits apply. This app does not require an API key or a separate video generation subscription.

On **Windows**, install Python 3.10+, FFmpeg with ffprobe and Node 22+ on PATH. In PowerShell inside the checkout, run the following once. Then use **Start Studio.cmd**.

```powershell
python -m venv work/clip-tools
.\work\clip-tools\Scripts\python.exe -m pip install -U "yt-dlp[default]"
python studio/app.py
```

## Clipper repair

The previous Firebase page and Render health check responded during testing. An actual one-second cut on Render returned HTTP 502 with a YouTube block. A local request for the same range on a [silent NASA video](https://www.youtube.com/watch?v=g1JmFq4JN0Q) produced all four formats. That result is specific to the tested network and source.

The old page could send 127.0.0.1 traffic to Render and retain a previous video after invalid input. The old downloader forced a series of specific player clients. The Docker image lacked the full [yt-dlp EJS setup](https://github.com/yt-dlp/yt-dlp/wiki/EJS). The new version uses the local origin, resets selections, enables Node and the default extractor, and reports access failures. Local files work independently of YouTube.

Run `npm start` to use the cutter alone. No npm dependencies. Use Node 22+, current yt-dlp with EJS, FFmpeg and ffprobe. The clipper checks `YT_DLP`, then the project venv above, then PATH. Update the venv with the same pip command if downloads stop working. Use only downloads permitted by the source, platform and rights holder. Use your original file or [YouTube Studio / Takeout](https://support.google.com/youtube/answer/56100/) when remote access fails. A soundtrack extraction includes dialogue and effects.

| Route | Behavior |
| --- | --- |
| `GET /health` | JSON liveness and local mode. Does not test YouTube. |
| `GET /api/cut?url=…&start=2&end=3&format=video` | URL-encode the YouTube URL. Times in seconds. Formats are video, audio, gif and frame. |
| `POST /api/cut?start=2&end=3&format=video` | Loopback only. Raw application/octet-stream body with a known size up to 1 GiB. |

The default clip limit is 600 seconds, GIFs are limited to 30 seconds and at most two cuts run at once. Adjust `MAX_CLIP_SECONDS`, `MAX_JOBS`, `PORT` or `HOST` for the cutter if needed. Studio expects a local cutter on port 8080.

## Data and deployment

**Keep original media, projects, exports and secrets out of Git.** Studio projects live under ignored `studio/projects/`. Git is not a backup for those files. Back up that folder separately. The Docker build includes only the Node cutter and public UI. Existing Firebase and Render configuration remains in the repo. Render auto-deploy is enabled in the blueprint. Check linked deployment settings before merging. Do not expose Studio or local credentials to a public server.

## Tests

```sh
npm test
python3 -m unittest discover -s studio -v
```

These run offline against synthetic media and a simulated upstream. The Python tests cover timeline validation, revision conflicts, history, local HTTP access, media sampling, grading, crop, timing, audio and partial renders. The Node tests check the UI state, local file outputs, link handling and errors.
