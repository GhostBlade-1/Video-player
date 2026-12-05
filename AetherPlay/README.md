# AetherPlay

A fast, focused glassmorphism video player for desktop (Electron) and the browser.

## Features

- **Zero-copy local streaming (Desktop)**: Streams local video files directly via a custom `aether-media://` HTTP-range protocol instead of loading files into RAM, enabling instant startup and scrubbing even on multi-gigabyte 4K files.
- **Playlists & queue**: Drop or select multiple videos, reorder/jump from the in-player queue drawer, and toggle auto-advance.
- **Full subtitle support**:
  - Automatic detection and extraction of embedded MKV/MP4 subtitle tracks via `ffprobe`/`ffmpeg` on desktop.
  - Automatic discovery of sidecar `.srt` / `.vtt` files in the same folder on desktop.
  - Drag-and-drop `.srt` / `.vtt` files directly onto the player.
  - Live subtitle sync delay (`-10s` to `+10s`) and customizable appearance (size, colors, opacity, vertical offset, bold, outline).
- **Playback & audio controls**:
  - Playback speed (`0.25×` to `3×`), single-video loop, and A-B scene repeat.
  - Audio volume boost up to **200%** via Web Audio API gain.
  - Multi-track audio selection.
  - Aspect ratio & fit modes (`Fit`, `Fill`, `Stretch`, `16:9`, `4:3`, `21:9`), Picture-in-Picture, and one-click PNG frame screenshots.
- **Library & instant resume**: Tracks watch progress and auto-captured video thumbnails with search, filter, and instant resume.
- **Keyboard shortcuts**: Press `?` inside the player at any time to view the shortcut overlay.

## Quick start

```bash
pnpm install

# Run in browser
pnpm dev

# Run Electron desktop app
pnpm app

# Build Windows installer (.exe)
pnpm package:win
```
