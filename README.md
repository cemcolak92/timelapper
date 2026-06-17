# ⏱️ Timelapper — Lap Times Video Editor

A fully in-browser editor that overlays **lap times**, **PIT / OUT LAP** labels and a
live **main counter** onto your videos, then exports an overlaid video. Built with
React + Vite; encoding runs entirely client-side via WebCodecs (no server, nothing
leaves your machine).

## Features

- 🎞️ **Multi-clip** — plays several videos in sequence and merges them into a single output.
- 🏁 **Lap lines** — laps are auto-numbered (01, 02…); the best lap is highlighted.
- 🛑 **PIT / OUT LAP** labels — shown at the top of the panel; disappear when their time is over.
- ⏲️ **Live main counter** — starts counting from 0 at the video moment you choose.
- 🎨 **Theme** — font size, colors, panel background; drag the overlay to reposition it.
- 💾 **Parameter persistence** — all settings are saved to `localStorage` and can be exported/imported as `.json` (use as a template).
- 📤 **MP4 (H.264 + AAC)** or **WebM** export, with a **hardware acceleration** option.
- 🔊 **Lossless audio** — the original AAC track is copied through packet-by-packet (no re-decode), so audio quality is preserved and large files stay memory-friendly.
- ⚡ **Source-quality bitrate** — by default the export targets the source video's own bitrate to preserve quality.
- 📁 Streams the export straight to a folder you pick (e.g. `dist/assets`) — never buffers the whole file in RAM.
- 📊 Live export status bar with phase + percentage + ETA.

## Requirements

- **Node.js 18+** (developed/tested on 21.x)
- A **Chromium-based browser** (Chrome / Edge) — MP4 export needs WebCodecs
  (`VideoEncoder` / `AudioEncoder`). Without WebCodecs it falls back to WebM.

## Setup

```bash
npm install
```

> **SSL note:** If your machine runs antivirus HTTPS inspection (e.g. Norton) that
> re-signs traffic with its own root, `npm install` may fail with
> `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. In that case create a local `.npmrc` with
> `cafile=./system-ca.pem` pointing to a CA bundle that includes that root. Both
> `.npmrc` and `system-ca.pem` are git-ignored (machine-specific) and are not needed
> on machines without SSL inspection.

## Running

| Command | Description |
|---|---|
| `npm run dev` | Start the dev server (HMR) and open the browser automatically. |
| `npm run build` | Produce a production build in `dist/`. |
| `npm run preview` | Serve the production build locally (to test after building). |

```bash
# Development (recommended)
npm run dev
# → http://localhost:5173/  (opens automatically)

# Production build + preview
npm run build
npm run preview
```

## Usage

1. Click **Add Video** and pick one or more videos.
2. Play the video and drop markers at the moments you want with the keyboard shortcuts.
3. Choose theme/counter settings and the export format/quality from the right panel.
4. Click **Save MP4** to export. (On the first export you pick the output folder once;
   later exports write there without asking.)

### Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `K` | Add lap line |
| `P` | PIT label |
| `O` | OUT LAP label |
| `← / →` | Step one frame |

## How export works

- **MP4** — WebCodecs `VideoEncoder` (H.264), muxed with `mp4-muxer`. The output is
  **streamed to disk**, so large files never hit an "array buffer allocation" error.
- **Quality** — the *Original (source quality)* preset targets the source's own bitrate
  (file size ÷ duration) so re-encoding preserves quality; fixed presets are also available.
- **Hardware acceleration** — a dropdown lets you choose *Auto / GPU / CPU*. The selected
  mode is **probe-verified** before the real run; if it fails, the export automatically
  retries in software (still MP4, never silently switches to WebM).
- **Audio** — when sources are AAC MP4/MOV, the original audio packets are **copied
  through losslessly** (no decode/re-encode). Otherwise it falls back to decode + AAC
  re-encode (normalized to 48 kHz / stereo).
- **WebM** — fallback for browsers without WebCodecs (MediaRecorder).

## Project structure

```
timelapper/
├─ index.html            # Vite entry point
├─ vite.config.js        # Vite + React plugin (port 5173, open: true)
├─ src/
│  ├─ main.jsx           # React root render
│  ├─ App.jsx            # All UI, state management, live preview
│  ├─ overlay.js         # Pure drawing logic (preview == output, identical)
│  ├─ export.js          # MP4 / WebM export, encoder selection, disk streaming
│  └─ audio-demux.js     # Audio: lossless AAC copy-through + decode fallback
└─ dist/                 # build output (git-ignored)
```

## Tech

React 18 · Vite 5 · WebCodecs · [mp4-muxer](https://github.com/Vanilagy/mp4-muxer) ·
[mp4box.js](https://github.com/gpac/mp4box.js) · File System Access API

## License

[MIT](LICENSE)
