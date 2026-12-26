# Director Studio

[Install and launch from the repository root](../README.md#start-on-a-mac). The editor needs Python 3.10+ and a recent FFmpeg build with libx264, AAC and ffprobe. The optional integrations are Node 22+ and yt-dlp for the clipper, plus a recent [Codex CLI](https://developers.openai.com/codex/cli/) signed in to ChatGPT. Manual editing works without an account or network.

## A first cut in six steps

1. Import your camera file or use **YouTube clip** for a permitted range. The first video starts the sequence. **＋ Shot** appends another. Use **Sheet** to inspect 12 time-ordered frames.
2. Scrub under the time ruler. Click the picture to pin a detail at that instant. The point is cleared when you move away. For a span, set **In** and **Out** with the playhead or enter seconds.
3. Give one direction. For example, “For this range only, cut to a static 1.25× crop centered on the marked point. Keep the sound and everything else unchanged.” Select reference frames if the request depends on appearance.
4. **Ask Codex** produces a proposed timeline. Play it, use **Show before**, then **Keep edit** or **Discard**. You can render the proposed range before accepting. Undo and redo retain up to 50 timeline changes per project.
5. For music or a voiceover, import a local track you have rights to. Move to the intended start and choose **＋ Cue**. Adjust source in and out, position, volume and the fade duration at both ends. Example direction “Bring in harbour.wav at 6.5 seconds, start from the beginning of the file and fade up over 0.4 seconds. Keep it at 18% under speech. End at 12 seconds with the same fade.”
6. Mark a short window around the problem and select **Render range**. Check cadence and sound. When approved, use **Export MP4** for the whole timeline. Both files are saved automatically to the project’s exports folder.

Use **＋** beside the project name for a fresh film. Refresh the page after edits from another tab. Separate projects have their own media copies, history and exports.

## What to expect

- **Live playback** runs in the browser. Static crops, color looks and clip levels update without a render. Playback can hesitate across sources, especially with long GOPs, and the browser mix is approximate. Use the rendered range for accurate review. Space toggles playback and arrows step by one output frame when the page has focus.
- **Proxy** makes an H.264 or AAC copy for difficult browser playback. Large or incompatible video may need a one-time transcode during import. Media is copied into the project. Allow room for proxies and exports. Imports are limited to 32 GiB per file.
- **Range review** decodes only intersecting sources with a short pre-roll, caps the long edge at 960 pixels and uses a fast encode. The whole-film export reads the imported originals, scales with Lanczos, encodes H.264 CRF 16 and mixes to 48 kHz stereo AAC at 256 kb/s. The five looks approximate the same RGB transforms in the browser and FFmpeg. Compare final color on your target display.
- **Picture replacement** works with existing footage. Split around an action, import the approved pickup or finished VFX plate, select the target shot, then click **Replace** on the new asset. It must be at least as long as the shot. Studio uses the beginning of the new picture, mutes its audio and places audible original sound on a separate cue. This is a hard cut. Get consent before changing a person’s likeness. Face synthesis, performance generation, masks, animated tracking and text-to-video are outside this version. See the [field guide](../docs/director-guide.html) for shot-specific options.
- **Scope** is one sequential picture track, up to 64 shots and 16 independently timed audio cues. Cues stay at absolute program times on manual trims and moves. Removing a shot drops cues starting beyond the new end. Shortening via a trim can require moving a late cue first. Ask Codex explicitly for ripple changes. Clips use source start and exclusive end in seconds. For log or HDR, prepare a Rec.709 SDR copy in Resolve. The importer rejects detected PQ and HLG. Preserve camera originals for finishing.

## What Codex sees

[Non-interactive Codex](https://developers.openai.com/codex/noninteractive/) runs in a new ephemeral, read-only CLI session per request. Studio passes the current timeline, media metadata including names, direction, playhead, selected shot, In/Out and pin coordinates. **Include reference frames** also sends up to six uncropped, ungraded source JPEGs sampled across the cut and at the playhead. It does not send a continuous video, audio or transcript. To keep material local, use manual controls and leave Codex off.

The model returns structured JSON, never an executable edit script. Studio checks media references, time bounds, dimensions, shot count, cue count and parameter ranges before showing the proposal. A valid proposal can still misinterpret the direction. The saved version changes only after approval. A three-minute prompt timeout keeps failed requests from blocking indefinitely. If prompting fails, check `codex login status`, network access and CLI version. The integration was tested with Codex CLI 0.179.0 and ChatGPT login.

## Export a review folder

**Frame** downloads a small source JPEG at the playhead, before reframing and color. **Sheet** stores a contact sheet, 12 source frames and technical JSON under `studio/projects/<project>/context/`. To vary the count or include a WAV from a local file, run from the repo root:

```sh
python3 studio/media.py /path/to/owned-video.mp4 --project first-cut --samples 12 --audio
```

This writes a unique review folder. Choose 1–64 samples. The optional WAV is the full first audio stream as 24-bit PCM. It includes everything mixed into that stream. Omit `--audio` for silent footage.

## Local service

Run `python3 studio/app.py --no-open --no-clipper --port 8787` for a browser-independent launch without automatically starting Node. Use the printed 127.0.0.1 URL. Studio checks the origin and host and is intended for one trusted local user. Timeline state is in `studio/projects/<name>/project.json`. Source copies are in `media/`, preview files in `cache/`, and finished MP4s in `exports/`. Keep the full folder together when moving a project.
