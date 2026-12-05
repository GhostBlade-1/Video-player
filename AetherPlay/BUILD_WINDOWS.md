# Building AetherPlay for Windows

Install dependencies with `pnpm install`, run the desktop app with `pnpm app`,
and create the Windows installer with `pnpm package:win`.

This produces a Windows installer (`.exe`) that registers AetherPlay with
common video file extensions, so Windows lists it under
**Right-click a video → Open with → Choose another app → AetherPlay**, and
you can tick **Always use this app** to make it the system default.

## Build

```bash
# 1. Install dependencies
pnpm install

# 2. Build the renderer and package as a Windows NSIS installer
pnpm package:win
```

The installer ends up in `dist/AetherPlay Setup <version>.exe`.

## Set as default video player on Windows

1. Run the installer.
2. Open **Settings → Apps → Default apps** → search **AetherPlay** → set per file
   type, OR right-click any `.mp4` / `.mkv` / etc. → **Open with → Choose another app → AetherPlay** → check **Always use this app**.

Registered extensions: `mp4`, `mkv`, `webm`, `mov`, `avi`, `m4v`, `wmv`, `flv`, `ts`, `m2ts`, `ogv`.

## Notes

- `electron-builder` NSIS targets need a Windows build host (or `wine` on Linux/macOS) to produce the `.exe`.
- File associations only take effect after the installer runs, because they write registry entries under `HKCU\Software\Classes`.
