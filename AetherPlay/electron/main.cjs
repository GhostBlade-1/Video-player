const { app, BrowserWindow, dialog, ipcMain, protocol } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

// Register custom streaming schemes before app is ready:
// - `aether-media://`     zero-copy HTTP Range streaming for natively supported files
// - `aether-transcode://` live FFmpeg remux / transcode stream for MKV/AVI/HEVC/AC3/DTS/etc.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "aether-media",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
    },
  },
  {
    scheme: "aether-transcode",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
    },
  },
]);

let mainWindow = null;
let pendingFilePath = null;
let videoReceiverReady = false;
const allowedMediaPaths = new Set();
const activeChildren = new Set();
const fileSizeCache = new Map();
const probeCache = new Map();
let activeTranscodeChild = null;

// Cap open-ended Range requests to 2 MB so rapid forward/backward seeks abort cleanly.
const MAX_STREAM_CHUNK_BYTES = 2 * 1024 * 1024;

const ffmpegPath = app.isPackaged
  ? path.join(process.resourcesPath, "ffmpeg", "ffmpeg.exe")
  : require("ffmpeg-static");
const ffprobePath = app.isPackaged
  ? path.join(process.resourcesPath, "ffmpeg", "ffprobe.exe")
  : require("ffprobe-static").path;

const MEDIA_EXTENSIONS =
  /\.(mp4|mkv|webm|mov|avi|m4v|ogv|wmv|flv|ts|m2ts|mpg|mpeg|3gp|vob|rmvb|asf|f4v)$/i;
const SUBTITLE_EXTENSIONS = /\.(srt|vtt)$/i;
const IMAGE_SUBTITLE_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "dvd_subtitle",
  "dvb_subtitle",
  "xsub",
]);

// Codecs/containers Chromium's <video> reliably plays natively without transcoding
const NATIVE_CONTAINERS = new Set(["mp4", "m4v", "webm", "ogv", "mov"]);
const NATIVE_VIDEO_CODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const NATIVE_AUDIO_CODECS = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);
const EIGHT_BIT_PIX_FMTS = new Set(["yuv420p", "yuvj420p", "nv12", "nv21"]);

const MIME_BY_EXT = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  ts: "video/mp2t",
  m2ts: "video/mp2t",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
  vob: "video/mpeg",
  asf: "video/x-ms-asf",
  f4v: "video/x-flv",
  rmvb: "application/vnd.rn-realmedia-vbr",
};

function mimeFor(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || "video/mp4";
}

function resolveMediaPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || !MEDIA_EXTENSIONS.test(value)) {
    throw new Error("Choose a supported video file first.");
  }
  const resolved = path.resolve(value);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error("The video file could not be found.");
  }
  return resolved;
}

function createMediaPayload(filePath) {
  const resolved = resolveMediaPath(filePath);
  const stat = fs.statSync(resolved);
  allowedMediaPaths.add(resolved);
  fileSizeCache.set(resolved, stat.size);
  return {
    name: path.basename(resolved),
    path: resolved,
    size: stat.size,
    mediaUrl: `aether-media://local/?path=${encodeURIComponent(resolved)}`,
  };
}

function createCancelableFileStream(filePath, start, end) {
  let nodeStream = null;
  let closed = false;

  return new ReadableStream({
    start(controller) {
      nodeStream = fs.createReadStream(filePath, {
        start,
        end,
        highWaterMark: 256 * 1024,
      });

      nodeStream.on("data", (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            nodeStream.pause();
          }
        } catch {
          closed = true;
          nodeStream.destroy();
        }
      });

      nodeStream.on("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
      });

      nodeStream.on("error", (err) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(err);
        } catch {
          // already closed
        }
      });
    },
    pull() {
      if (!closed && nodeStream && nodeStream.isPaused()) {
        nodeStream.resume();
      }
    },
    cancel() {
      closed = true;
      if (nodeStream) {
        nodeStream.destroy();
        nodeStream = null;
      }
    },
  });
}

function runMediaTool(executable, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const timer = setTimeout(() => child.kill(), timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > 48 * 1024 * 1024) child.kill();
      else stdout.push(chunk);
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes < 64 * 1024) {
        stderr.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (code !== 0) {
        return reject(
          new Error(Buffer.concat(stderr).toString("utf8").trim() || "Media processing failed."),
        );
      }
      resolve(Buffer.concat(stdout));
    });
  });
}

async function probeMediaFile(videoPath) {
  if (probeCache.has(videoPath)) return probeCache.get(videoPath);

  const output = await runMediaTool(ffprobePath, [
    "-v",
    "error",
    "-show_entries",
    "format=duration,format_name:stream=index,codec_type,codec_name,pix_fmt,width,height,channels:stream_tags=language,title",
    "-of",
    "json",
    videoPath,
  ]);
  const data = JSON.parse(output.toString("utf8"));
  const streams = data.streams || [];
  const videoStream = streams.find((s) => s.codec_type === "video") || null;
  const audioStreams = streams
    .filter((s) => s.codec_type === "audio")
    .map((s, idx) => {
      const lang = s.tags?.language || "";
      const title = s.tags?.title || "";
      const codec = s.codec_name || "";
      const ch = s.channels ? `${s.channels}ch` : "";
      const label =
        title ||
        [lang ? lang.toUpperCase() : `Audio ${idx + 1}`, codec.toUpperCase(), ch]
          .filter(Boolean)
          .join(" · ");
      return {
        streamIndex: s.index,
        codec,
        lang,
        channels: s.channels || 0,
        label,
      };
    });

  const ext = path.extname(videoPath).slice(1).toLowerCase();
  const videoCodec = (videoStream?.codec_name || "").toLowerCase();
  const pixFmt = (videoStream?.pix_fmt || "").toLowerCase();
  const primaryAudioCodec = (audioStreams[0]?.codec || "").toLowerCase();
  const duration = Number(data.format?.duration) || 0;

  const is8BitH264 = videoCodec === "h264" && (!pixFmt || EIGHT_BIT_PIX_FMTS.has(pixFmt));
  const videoNativelyPlayable =
    !videoStream ||
    (NATIVE_VIDEO_CODECS.has(videoCodec) && (videoCodec !== "h264" || is8BitH264));
  const audioNativelyPlayable =
    audioStreams.length === 0 || NATIVE_AUDIO_CODECS.has(primaryAudioCodec);
  const containerNativelyPlayable = NATIVE_CONTAINERS.has(ext);

  // MKV with H.264 8-bit + AAC/Opus/MP3/FLAC can often play natively,
  // but AC3/EAC3/DTS/TrueHD/HEVC/Hi10p/AVI/WMV/FLV/TS need FFmpeg remux/transcode.
  const canPlayNative =
    (containerNativelyPlayable || ext === "mkv") &&
    videoNativelyPlayable &&
    audioNativelyPlayable;

  // Fast remux (zero video re-encoding) whenever video is already 8-bit H.264
  const canCopyVideo = is8BitH264;

  const result = {
    duration,
    videoCodec,
    pixFmt,
    width: videoStream?.width || 0,
    height: videoStream?.height || 0,
    audioTracks: audioStreams,
    needsTranscode: !canPlayNative,
    canCopyVideo,
  };
  probeCache.set(videoPath, result);
  return result;
}

function killActiveTranscode() {
  if (activeTranscodeChild) {
    try {
      activeTranscodeChild.kill("SIGKILL");
    } catch {
      // ignore
    }
    activeChildren.delete(activeTranscodeChild);
    activeTranscodeChild = null;
  }
}

function registerMediaProtocols() {
  // 1. Direct zero-copy Range streaming
  protocol.handle("aether-media", async (request) => {
    try {
      const url = new URL(request.url);
      const rawPath = url.searchParams.get("path");
      if (!rawPath) return new Response("Missing path", { status: 400 });

      const resolved = path.resolve(rawPath);
      if (!allowedMediaPaths.has(resolved) || !MEDIA_EXTENSIONS.test(resolved)) {
        return new Response("Forbidden", { status: 403 });
      }

      let fileSize = fileSizeCache.get(resolved);
      if (fileSize === undefined) {
        try {
          const stat = await fs.promises.stat(resolved);
          fileSize = stat.size;
          fileSizeCache.set(resolved, fileSize);
        } catch {
          return new Response("Not Found", { status: 404 });
        }
      }

      const contentType = mimeFor(resolved);

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(fileSize),
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          },
        });
      }

      const rangeHeader = request.headers.get("range");
      if (rangeHeader) {
        const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
        if (!match) {
          return new Response("Invalid Range", {
            status: 416,
            headers: { "Content-Range": `bytes */${fileSize}` },
          });
        }

        let start;
        let end;
        if (match[1] === "" && match[2] !== "") {
          const suffix = parseInt(match[2], 10);
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        } else {
          start = match[1] ? parseInt(match[1], 10) : 0;
          end = match[2]
            ? Math.min(parseInt(match[2], 10), fileSize - 1)
            : Math.min(start + MAX_STREAM_CHUNK_BYTES - 1, fileSize - 1);
        }

        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: { "Content-Range": `bytes */${fileSize}` },
          });
        }

        const chunkSize = end - start + 1;
        const stream = createCancelableFileStream(resolved, start, end);
        return new Response(stream, {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(chunkSize),
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          },
        });
      }

      const stream = createCancelableFileStream(resolved, 0, Math.max(0, fileSize - 1));
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(fileSize),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      console.error("aether-media protocol error:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  });

  // 2. Universal live FFmpeg remux / transcode stream for ANY format or codec
  protocol.handle("aether-transcode", async (request) => {
    try {
      const url = new URL(request.url);
      const rawPath = url.searchParams.get("path");
      if (!rawPath) return new Response("Missing path", { status: 400 });

      const resolved = path.resolve(rawPath);
      if (!allowedMediaPaths.has(resolved) || !MEDIA_EXTENSIONS.test(resolved)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!fs.existsSync(resolved)) {
        return new Response("Not Found", { status: 404 });
      }

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Cache-Control": "no-store",
          },
        });
      }

      const startSec = Math.max(0, parseFloat(url.searchParams.get("start") || "0") || 0);
      const audioParam = url.searchParams.get("audio");
      const audioIdx =
        audioParam !== null && audioParam !== "" && Number.isInteger(Number(audioParam))
          ? Number(audioParam)
          : null;
      const forceEncode = url.searchParams.get("encode") === "1";

      let probe = null;
      try {
        probe = await probeMediaFile(resolved);
      } catch {
        // Proceed with safe software transcode if probe fails
      }

      const copyVideo = !forceEncode && Boolean(probe?.canCopyVideo);
      const args = ["-v", "error"];
      if (startSec > 0) {
        // Fast input seeking before `-i` jumps straight to nearest keyframe
        args.push("-ss", startSec.toFixed(3));
      }
      args.push("-i", resolved);
      args.push("-map", "0:v:0?");
      if (audioIdx !== null && audioIdx >= 0) {
        args.push("-map", `0:${audioIdx}?`);
      } else {
        args.push("-map", "0:a:0?");
      }

      if (copyVideo) {
        args.push("-c:v", "copy");
      } else {
        // Fast real-time H.264 8-bit transcode; downscale >1080p to 1080p for smooth playback
        args.push(
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-tune",
          "zerolatency",
          "-crf",
          "22",
          "-pix_fmt",
          "yuv420p",
          "-g",
          "48",
        );
        if (probe && probe.width > 1920) {
          args.push("-vf", "scale=1920:-2");
        }
      }

      args.push(
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-b:a",
        "192k",
        "-fflags",
        "+genpts",
        "-avoid_negative_ts",
        "make_zero",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
      );

      // Stop any previous transcode before spawning a new one
      killActiveTranscode();

      let child = null;
      let closed = false;

      const stream = new ReadableStream({
        start(controller) {
          child = spawn(ffmpegPath, args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          activeTranscodeChild = child;
          activeChildren.add(child);

          child.stdout.on("data", (chunk) => {
            if (closed) return;
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                child.stdout.pause();
              }
            } catch {
              closed = true;
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          });

          child.stderr.on("data", () => {
            // Drain stderr so ffmpeg never blocks on pipe buffer
          });

          child.on("close", () => {
            activeChildren.delete(child);
            if (activeTranscodeChild === child) activeTranscodeChild = null;
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          });

          child.on("error", (err) => {
            activeChildren.delete(child);
            if (activeTranscodeChild === child) activeTranscodeChild = null;
            if (closed) return;
            closed = true;
            try {
              controller.error(err);
            } catch {
              // already closed
            }
          });
        },
        pull() {
          if (!closed && child?.stdout?.isPaused()) {
            child.stdout.resume();
          }
        },
        cancel() {
          closed = true;
          if (child) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            activeChildren.delete(child);
            if (activeTranscodeChild === child) activeTranscodeChild = null;
            child = null;
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "video/mp4",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      console.error("aether-transcode protocol error:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  });
}

// IPC: Native multi-file picker returning zero-copy streaming payloads
ipcMain.handle("media:open-dialog", async () => {
  const result = await dialog.showOpenDialog(mainWindow || undefined, {
    title: "Open Video",
    properties: ["openFile", "multiSelections"],
    filters: [
      {
        name: "Video Files",
        extensions: [
          "mp4",
          "mkv",
          "webm",
          "mov",
          "avi",
          "m4v",
          "ogv",
          "wmv",
          "flv",
          "ts",
          "m2ts",
          "mpg",
          "mpeg",
          "3gp",
          "vob",
          "rmvb",
          "asf",
          "f4v",
        ],
      },
      { name: "All Files", extensions: ["*"] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return [];
  const payloads = [];
  for (const fp of result.filePaths) {
    try {
      payloads.push(createMediaPayload(fp));
    } catch (err) {
      console.warn("Skipping unreadable media file:", fp, err);
    }
  }
  return payloads;
});

// IPC: Re-open a known local path from history without re-picking
ipcMain.handle("media:open-path", async (_event, filePath) => {
  try {
    return createMediaPayload(filePath);
  } catch {
    return null;
  }
});

// IPC: Probe video format, codecs, duration, and audio tracks via ffprobe
ipcMain.handle("media:probe", async (_event, value) => {
  const videoPath = resolveMediaPath(value);
  return probeMediaFile(videoPath);
});

// IPC: Stop any active transcode process when closing the player
ipcMain.handle("media:stop-transcode", () => {
  killActiveTranscode();
});

// IPC: Probe embedded subtitle tracks via ffprobe
ipcMain.handle("media:list-subtitles", async (_event, value) => {
  const videoPath = resolveMediaPath(value);
  const output = await runMediaTool(ffprobePath, [
    "-v",
    "error",
    "-select_streams",
    "s",
    "-show_entries",
    "stream=index,codec_name:stream_tags=language,title",
    "-of",
    "json",
    videoPath,
  ]);
  const metadata = JSON.parse(output.toString("utf8"));
  const tracks = (metadata.streams || []).map((stream, index) => ({
    streamIndex: stream.index,
    codec: stream.codec_name || "unknown",
    lang: stream.tags?.language || "",
    label: stream.tags?.title || stream.tags?.language || `Subtitle ${index + 1}`,
    supported: !IMAGE_SUBTITLE_CODECS.has(stream.codec_name),
  }));
  const counts = new Map();
  tracks.forEach((track) => counts.set(track.label, (counts.get(track.label) || 0) + 1));
  const seen = new Map();
  return tracks.map((track) => {
    if (counts.get(track.label) < 2) return track;
    const number = (seen.get(track.label) || 0) + 1;
    seen.set(track.label, number);
    return { ...track, label: `${track.label} #${number}` };
  });
});

// IPC: Extract embedded subtitle track as WebVTT via ffmpeg
ipcMain.handle("media:extract-subtitle", async (_event, value, streamIndex) => {
  const videoPath = resolveMediaPath(value);
  if (!Number.isInteger(streamIndex) || streamIndex < 0) {
    throw new Error("Invalid subtitle track.");
  }
  const output = await runMediaTool(ffmpegPath, [
    "-v",
    "error",
    "-i",
    videoPath,
    "-map",
    `0:${streamIndex}`,
    "-c:s",
    "webvtt",
    "-f",
    "webvtt",
    "pipe:1",
  ]);
  return output.toString("utf8");
});

// IPC: Auto-discover matching sidecar .srt / .vtt subtitle files in the same folder
ipcMain.handle("media:find-sidecar-subtitles", async (_event, value) => {
  const videoPath = resolveMediaPath(value);
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath, path.extname(videoPath)).toLowerCase();
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];

  for (const entry of entries) {
    if (!entry.isFile() || !SUBTITLE_EXTENSIONS.test(entry.name)) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.startsWith(base)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.size > 10 * 1024 * 1024) continue;
      const buffer = fs.readFileSync(fullPath);
      const langMatch = /\.([a-z]{2,3})\.(srt|vtt)$/i.exec(entry.name);
      results.push({
        name: entry.name,
        lang: langMatch ? langMatch[1].toLowerCase() : "",
        buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      });
    } catch {
      // Ignore unreadable sidecar
    }
  }
  return results;
});

function findVideoArg(argv) {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a || a.startsWith("--")) continue;
    if (MEDIA_EXTENSIONS.test(a) && fs.existsSync(a)) return a;
  }
  return null;
}

function sendFileToRenderer(filePath) {
  if (!mainWindow || !filePath) return;
  try {
    const payload = createMediaPayload(filePath);
    mainWindow.webContents.send("open-video", payload);
  } catch (err) {
    console.error("Failed to open video file:", err);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 400,
    minHeight: 540,
    backgroundColor: "#0b1020",
    title: "AetherPlay",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      enableBlinkFeatures: "AudioVideoTracks",
    },
  });

  mainWindow.loadFile(path.join(__dirname, "..", "dist-electron", "index.html"));

  mainWindow.on("closed", () => {
    killActiveTranscode();
    mainWindow = null;
    videoReceiverReady = false;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const file = findVideoArg(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (file) {
        if (videoReceiverReady) sendFileToRenderer(file);
        else pendingFilePath = file;
      }
    } else if (file) {
      pendingFilePath = file;
    }
  });

  app.on("open-file", (e, filePath) => {
    e.preventDefault();
    if (mainWindow && videoReceiverReady) sendFileToRenderer(filePath);
    else pendingFilePath = filePath;
  });

  app.whenReady().then(() => {
    registerMediaProtocols();
    pendingFilePath = findVideoArg(process.argv);
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    killActiveTranscode();
    for (const child of activeChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    activeChildren.clear();
  });

  ipcMain.handle("get-pending-file", () => {
    videoReceiverReady = true;
    if (!pendingFilePath) return null;
    const target = pendingFilePath;
    pendingFilePath = null;
    try {
      return createMediaPayload(target);
    } catch {
      return null;
    }
  });
}
