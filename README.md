# reelshit

Paste a YouTube link, pick start and end, download the clip (mp4, mp3, gif or a screenshot).

- `public/index.html`: the whole page (YouTube player, start/end with ±0.1s and "now", preview, download).
- `server.js`: `/api/cut?url&start&end&format` runs yt-dlp + ffmpeg and returns the file. No npm dependencies.

## Run locally

```bash
brew install yt-dlp ffmpeg
node server.js   # http://localhost:8080
```

## Deploy (free, Render)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/rupeshcash/reelshit)

Docker web service on the free plan (`render.yaml`), served at `reelshit.onrender.com`.
The free plan sleeps after 15 idle minutes; the first visit after that takes ~30s.

Limits: clips up to 10 min (`MAX_CLIP_SECONDS`), gifs up to 30s, 2 cuts at a time (`MAX_JOBS`).
