// Bridge between the Electron main process and the React renderer.
// Desktop videos stream directly via `aether-media://` when natively supported,
// or automatically switch to live FFmpeg remux/transcode via `aether-transcode://`
// for MKV/HEVC/10-bit/AVI/WMV/FLV/AC3/EAC3/DTS files.

export type DesktopVideoPayload = {
  name: string;
  path: string;
  size: number;
  mediaUrl: string;
};

export type ProbedAudioTrack = {
  streamIndex: number;
  codec: string;
  lang: string;
  channels: number;
  label: string;
};

export type MediaProbeResult = {
  duration: number;
  videoCodec: string;
  pixFmt: string;
  width: number;
  height: number;
  audioTracks: ProbedAudioTrack[];
  needsTranscode: boolean;
  canCopyVideo: boolean;
};

export type EmbeddedSubtitle = {
  streamIndex: number;
  codec: string;
  lang: string;
  label: string;
  supported: boolean;
};

export type SidecarSubtitle = {
  name: string;
  lang: string;
  buffer: ArrayBuffer;
};

export type LocalVideoFile = File & { path?: string };

/** Unified media item usable in both Electron desktop and browser modes. */
export type MediaItem = {
  id: string;
  name: string;
  size: number;
  filePath?: string;
  mediaUrl?: string;
  file?: LocalVideoFile;
};

type ElectronAPI = {
  onOpenVideo: (cb: (p: DesktopVideoPayload) => void) => () => void;
  getPendingFile: () => Promise<DesktopVideoPayload | null>;
  media: {
    openDialog: () => Promise<DesktopVideoPayload[]>;
    openPath: (filePath: string) => Promise<DesktopVideoPayload | null>;
    probe: (filePath: string) => Promise<MediaProbeResult>;
    stopTranscode: () => Promise<void>;
    listSubtitles: (filePath: string) => Promise<EmbeddedSubtitle[]>;
    extractSubtitle: (filePath: string, streamIndex: number) => Promise<string>;
    findSidecarSubtitles: (filePath: string) => Promise<SidecarSubtitle[]>;
  };
  isElectron: boolean;
};

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export const isElectron = () =>
  typeof window !== "undefined" && !!window.electronAPI?.isElectron;

export function buildTranscodeUrl(
  filePath: string,
  startSeconds = 0,
  audioStreamIndex?: number | null,
  forceEncode = false,
): string {
  const params = new URLSearchParams();
  params.set("path", filePath);
  if (startSeconds > 0) params.set("start", startSeconds.toFixed(3));
  if (audioStreamIndex !== undefined && audioStreamIndex !== null && audioStreamIndex >= 0) {
    params.set("audio", String(audioStreamIndex));
  }
  if (forceEncode) params.set("encode", "1");
  return `aether-transcode://local/?${params.toString()}`;
}

export function payloadToMediaItem(p: DesktopVideoPayload): MediaItem {
  return {
    id: `${p.name}::${p.size}`,
    name: p.name,
    size: p.size,
    filePath: p.path,
    mediaUrl: p.mediaUrl,
  };
}

export function fileToMediaItem(file: LocalVideoFile): MediaItem {
  return {
    id: `${file.name}::${file.size}`,
    name: file.name,
    size: file.size,
    filePath: file.path || undefined,
    file,
  };
}
