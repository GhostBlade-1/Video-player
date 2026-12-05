import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import {
  Play,
  Pause,
  Volume2,
  Volume1,
  VolumeX,
  Maximize2,
  Minimize2,
  Gauge,
  Captions,
  AudioLines,
  ArrowLeft,
  SkipBack,
  SkipForward,
  ChevronLeft,
  ChevronRight,
  Plus,
  Type,
  Repeat,
  PictureInPicture2,
  Camera,
  Ratio,
  ListVideo,
  Keyboard,
  X,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  bufferToVttText,
  fileToVttText,
  shiftVttTimestamps,
  vttTextToUrl,
} from "@/lib/srt";
import {
  DEFAULT_SUBTITLE_STYLE,
  hexToRgba,
  loadSubtitleStyle,
  saveSubtitleStyle,
  SUBTITLE_OFFSET_MAX,
  SUBTITLE_OFFSET_MIN,
  type SubtitleStyle,
} from "@/lib/subtitle-style";
import { upsertHistory } from "@/lib/history";
import { putVideo, MAX_STORED_BYTES } from "@/lib/video-store";
import {
  loadPlayerPrefs,
  savePlayerPrefs,
  type PlayerPrefs,
  type VideoFitMode,
} from "@/lib/player-prefs";
import {
  buildTranscodeUrl,
  type EmbeddedSubtitle,
  type MediaItem,
  type MediaProbeResult,
} from "@/lib/electron-bridge";

type SubTrack = {
  id: string;
  label: string;
  rawVtt: string;
  url: string;
  lang?: string;
};
type SubtitleOption = { id: string; label: string; lang: string };

type Props = {
  media: MediaItem;
  startAt?: number;
  playlist?: MediaItem[];
  currentIndex?: number;
  onSelectIndex?: (index: number) => void;
  onRemoveFromPlaylist?: (index: number) => void;
  onAddVideos?: () => void;
  onClose: () => void;
  embedded?: boolean;
};

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const FIT_MODES: { value: VideoFitMode; label: string }[] = [
  { value: "contain", label: "Fit (Original)" },
  { value: "cover", label: "Fill (Crop)" },
  { value: "fill", label: "Stretch" },
  { value: "16:9", label: "16:9" },
  { value: "4:3", label: "4:3" },
  { value: "21:9", label: "21:9 Cinema" },
];

type MenuKey = null | "speed" | "subs" | "substyle" | "audio" | "fit" | "playlist";

function fmt(t: number) {
  if (!Number.isFinite(t) || t < 0) return "0:00";
  const s = Math.floor(t % 60)
    .toString()
    .padStart(2, "0");
  const m = Math.floor((t / 60) % 60);
  const h = Math.floor(t / 3600);
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function GlassPlayer({
  media,
  startAt = 0,
  playlist = [],
  currentIndex = 0,
  onSelectIndex,
  onRemoveFromPlaylist,
  onAddVideos,
  onClose,
  embedded = false,
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const subInputRef = useRef<HTMLInputElement>(null);
  const subtitleElements = useRef(new Map<string, HTMLTrackElement>());
  const hideTimer = useRef<number | null>(null);
  const osdTimer = useRef<number | null>(null);
  const initializedMediaId = useRef("");
  const capturedThumbFor = useRef("");
  const shouldAutoPlayRef = useRef(true);

  // Smooth, non-stalling seek state
  const pendingSeekTargetRef = useRef<number | null>(null);
  const seekCommitTimerRef = useRef<number | null>(null);
  const accumulatedDeltaRef = useRef(0);
  const deltaResetTimerRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);

  // Web Audio boost refs (lazily created only when volume > 100%)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const mediaSourceRef = useRef<MediaElementAudioSourceNode | null>(null);

  const [prefs, setPrefs] = useState<PlayerPrefs>(() => loadPlayerPrefs());
  const [src, setSrc] = useState<string>("");
  const [probe, setProbe] = useState<MediaProbeResult | null>(null);
  const [transcodeMode, setTranscodeMode] = useState(false);
  const [forceEncode, setForceEncode] = useState(false);
  const [transcodeOffset, setTranscodeOffset] = useState(0);
  const [selectedAudioStream, setSelectedAudioStream] = useState<number | null>(null);
  const [buffering, setBuffering] = useState(false);

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const [showUi, setShowUi] = useState(true);
  const [openMenu, setOpenMenu] = useState<MenuKey>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [subDropActive, setSubDropActive] = useState(false);
  const [osdMessage, setOsdMessage] = useState<string | null>(null);
  const [subStyle, setSubStyle] = useState<SubtitleStyle>(() => loadSubtitleStyle());
  const [subDelay, setSubDelay] = useState(0); // seconds (-10 .. +10)

  // A-B Loop state
  const [abStart, setAbStart] = useState<number | null>(null);
  const [abEnd, setAbEnd] = useState<number | null>(null);

  const [subs, setSubs] = useState<SubTrack[]>([]);
  const [embeddedSubs, setEmbeddedSubs] = useState<EmbeddedSubtitle[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleOption[]>([]);
  const [activeSub, setActiveSub] = useState<string | null>(null);
  const [extractingSubtitle, setExtractingSubtitle] = useState<number | null>(null);
  const [subtitleError, setSubtitleError] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [trackTick, setTrackTick] = useState(0);
  const [embeddedError, setEmbeddedError] = useState("");
  const [embeddedLoading, setEmbeddedLoading] = useState(false);
  const [captionText, setCaptionText] = useState("");
  const [controlsHeight, setControlsHeight] = useState(144);

  const [nativeAudioTracks, setNativeAudioTracks] = useState<
    { id: string; label: string; lang: string }[]
  >([]);
  const [activeNativeAudio, setActiveNativeAudio] = useState<string | null>(null);

  const hasNext = playlist.length > 1 && currentIndex < playlist.length - 1;
  const hasPrev = playlist.length > 1 && currentIndex > 0;

  // Total duration (falls back to ffprobe duration for live fMP4 transcoded streams)
  const effectiveDuration =
    Number.isFinite(duration) && duration > 0 ? duration : probe?.duration || 0;

  const patchPrefs = useCallback((patch: Partial<PlayerPrefs>) => {
    setPrefs((cur) => {
      const next = { ...cur, ...patch };
      savePlayerPrefs(next);
      return next;
    });
  }, []);

  const flashOsd = useCallback((msg: string) => {
    setOsdMessage(msg);
    if (osdTimer.current) window.clearTimeout(osdTimer.current);
    osdTimer.current = window.setTimeout(() => setOsdMessage(null), 1500);
  }, []);

  // Commit a target seek position cleanly for BOTH native and transcoded streams
  const commitSeek = useCallback(
    (target: number) => {
      const v = videoRef.current;
      const maxTime = effectiveDuration > 0 ? effectiveDuration : target;
      const clamped = Math.min(maxTime, Math.max(0, target));

      if (transcodeMode && media.filePath) {
        // If target is already buffered inside the active fMP4 stream, seek in-memory instantly
        if (
          v &&
          v.readyState >= 1 &&
          clamped >= transcodeOffset &&
          clamped <= transcodeOffset + bufferedEnd - 0.2
        ) {
          try {
            v.currentTime = clamped - transcodeOffset;
            return;
          } catch {
            // Fall through to stream restart
          }
        }
        // Otherwise fast-seek FFmpeg to the target timestamp
        shouldAutoPlayRef.current = v ? !v.paused || playing : true;
        setBuffering(true);
        setBufferedEnd(0);
        setTranscodeOffset(clamped);
        return;
      }

      if (!v || v.readyState < 1) return;
      try {
        v.currentTime = clamped;
      } catch {
        // Ignore transient InvalidStateError
      }
    },
    [effectiveDuration, transcodeMode, media.filePath, transcodeOffset, bufferedEnd, playing],
  );

  // Unified, lag-free skip forward/backward handler for both buttons and keyboard
  const seekBy = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      if (!transcodeMode && v.readyState < 1) return;

      const maxTime = effectiveDuration > 0 ? effectiveDuration : Infinity;
      const currentAbs = transcodeMode ? transcodeOffset + (v.currentTime || 0) : v.currentTime;
      const base = pendingSeekTargetRef.current ?? currentAbs;
      const target = Math.min(maxTime, Math.max(0, base + delta));

      pendingSeekTargetRef.current = target;
      setTime(target);

      // Accumulate OSD delta when tapping rapidly (e.g. +10s -> +20s -> +30s)
      if (
        (delta > 0 && accumulatedDeltaRef.current < 0) ||
        (delta < 0 && accumulatedDeltaRef.current > 0)
      ) {
        accumulatedDeltaRef.current = delta;
      } else {
        accumulatedDeltaRef.current += delta;
      }
      const total = accumulatedDeltaRef.current;
      flashOsd(`${total > 0 ? "+" : ""}${total}s (${fmt(target)})`);

      if (deltaResetTimerRef.current) window.clearTimeout(deltaResetTimerRef.current);
      deltaResetTimerRef.current = window.setTimeout(() => {
        accumulatedDeltaRef.current = 0;
      }, 700);

      if (seekCommitTimerRef.current) window.clearTimeout(seekCommitTimerRef.current);
      if (transcodeMode) {
        // Slight coalesce (180ms) in transcode mode so rapid taps spawn only ONE ffmpeg seek
        seekCommitTimerRef.current = window.setTimeout(() => {
          seekCommitTimerRef.current = null;
          if (pendingSeekTargetRef.current !== null) {
            commitSeek(pendingSeekTargetRef.current);
          }
        }, 180);
      } else if (!v.seeking) {
        commitSeek(target);
      } else {
        seekCommitTimerRef.current = window.setTimeout(() => {
          seekCommitTimerRef.current = null;
          if (pendingSeekTargetRef.current !== null) {
            commitSeek(pendingSeekTargetRef.current);
          }
        }, 60);
      }
    },
    [commitSeek, flashOsd, transcodeMode, transcodeOffset, effectiveDuration],
  );

  // Persist subtitle appearance
  useEffect(() => {
    saveSubtitleStyle(subStyle);
  }, [subStyle]);

  const patchSubStyle = (patch: Partial<SubtitleStyle>) =>
    setSubStyle((cur) => ({ ...cur, ...patch }));

  // Apply volume (including Web Audio gain boost above 100%)
  const applyAudioVolume = useCallback((vol: number, isMuted: boolean) => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = isMuted;
    if (vol <= 1) {
      v.volume = Math.max(0, vol);
      if (gainNodeRef.current) gainNodeRef.current.gain.value = 1;
      return;
    }
    v.volume = 1;
    try {
      if (!audioCtxRef.current) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const source = ctx.createMediaElementSource(v);
        const gain = ctx.createGain();
        source.connect(gain);
        gain.connect(ctx.destination);
        audioCtxRef.current = ctx;
        mediaSourceRef.current = source;
        gainNodeRef.current = gain;
      }
      if (audioCtxRef.current.state === "suspended") {
        void audioCtxRef.current.resume().catch(() => {});
      }
      if (gainNodeRef.current) {
        gainNodeRef.current.gain.value = Math.min(2, vol);
      }
    } catch {
      // Fallback gracefully if Web Audio cannot attach
    }
  }, []);

  useEffect(() => {
    applyAudioVolume(prefs.volume, prefs.muted);
  }, [prefs.volume, prefs.muted, applyAudioVolume]);

  // Clean up Web Audio context & any active FFmpeg transcode on unmount
  useEffect(() => {
    return () => {
      void window.electronAPI?.media.stopTranscode?.();
      try {
        mediaSourceRef.current?.disconnect();
        gainNodeRef.current?.disconnect();
        void audioCtxRef.current?.close();
      } catch {
        // ignore
      }
    };
  }, []);

  // Reset per-video state & probe format compatibility on desktop
  useEffect(() => {
    let cancelled = false;
    let revokeUrl: string | null = null;

    pendingSeekTargetRef.current = null;
    accumulatedDeltaRef.current = 0;
    isScrubbingRef.current = false;
    shouldAutoPlayRef.current = true;
    initializedMediaId.current = "";

    setProbe(null);
    setTranscodeMode(false);
    setForceEncode(false);
    setTranscodeOffset(0);
    setSelectedAudioStream(null);
    setSubtitleTracks([]);
    setNativeAudioTracks([]);
    setActiveNativeAudio(null);
    setActiveSub(null);
    setCaptionText("");
    setSubtitleError("");
    setPlaybackError("");
    setSubs([]);
    setSubDelay(0);
    setAbStart(null);
    setAbEnd(null);
    setDuration(0);
    setTime(startAt > 0 ? startAt : 0);
    setBufferedEnd(0);

    const api = window.electronAPI?.media;
    if (media.filePath && api?.probe) {
      setBuffering(true);
      api
        .probe(media.filePath)
        .then((result) => {
          if (cancelled) return;
          setProbe(result);
          if (result.duration > 0) setDuration(result.duration);
          if (result.audioTracks.length > 0) {
            setSelectedAudioStream(result.audioTracks[0].streamIndex);
          }
          if (result.needsTranscode) {
            setTranscodeMode(true);
            setTranscodeOffset(startAt > 0 ? startAt : 0);
          } else {
            setTranscodeMode(false);
            setSrc(media.mediaUrl || "");
          }
        })
        .catch(() => {
          if (cancelled) return;
          // If probe fails, try direct stream first; onError will auto-fallback to transcode
          setTranscodeMode(false);
          setSrc(media.mediaUrl || "");
        });
    } else if (media.mediaUrl) {
      setSrc(media.mediaUrl);
    } else if (media.file) {
      revokeUrl = URL.createObjectURL(media.file);
      setSrc(revokeUrl);
      if (!media.filePath && media.file.size <= MAX_STORED_BYTES) {
        void putVideo(media.id, media.file);
      }
    } else {
      setSrc("");
    }

    return () => {
      cancelled = true;
      if (revokeUrl) URL.revokeObjectURL(revokeUrl);
      void window.electronAPI?.media.stopTranscode?.();
    };
  }, [media, startAt]);

  // Update transcoded stream URL whenever transcodeMode, offset, audio track, or forceEncode changes
  useEffect(() => {
    if (!transcodeMode || !media.filePath) return;
    setPlaybackError("");
    setBuffering(true);
    const url = buildTranscodeUrl(
      media.filePath,
      transcodeOffset,
      selectedAudioStream,
      forceEncode,
    );
    setSrc(url);
  }, [transcodeMode, media.filePath, transcodeOffset, selectedAudioStream, forceEncode]);

  // Free subtitle blob URLs when dropped or unmounted
  const subsRef = useRef<SubTrack[]>([]);
  useEffect(() => {
    const previous = subsRef.current;
    previous
      .filter((old) => !subs.some((cur) => cur.url === old.url))
      .forEach((old) => URL.revokeObjectURL(old.url));
    subsRef.current = subs;
  }, [subs]);
  useEffect(() => () => subsRef.current.forEach((track) => URL.revokeObjectURL(track.url)), []);

  // Re-generate shifted VTT URLs whenever subDelay or transcodeOffset changes
  // (in transcode mode, video.currentTime starts at 0 at transcodeOffset, so shift by -transcodeOffset)
  const effectiveSubOffset = subDelay - (transcodeMode ? transcodeOffset : 0);
  useEffect(() => {
    setSubs((current) => {
      if (current.length === 0) return current;
      return current.map((track) => {
        const shifted = shiftVttTimestamps(track.rawVtt, effectiveSubOffset);
        const url = vttTextToUrl(shifted);
        return { ...track, url };
      });
    });
  }, [effectiveSubOffset]);

  // Probe embedded subtitles + auto-discover sidecar .srt/.vtt files on desktop
  useEffect(() => {
    const filePath = media.filePath;
    const api = window.electronAPI?.media;
    setEmbeddedSubs([]);
    setEmbeddedError("");
    if (!filePath || !api) {
      setEmbeddedLoading(false);
      return;
    }
    let cancelled = false;
    setEmbeddedLoading(true);

    const loadEmbedded = (attempt: number) => {
      api
        .listSubtitles(filePath)
        .then((tracks) => {
          if (cancelled) return;
          setEmbeddedSubs(tracks);
          setEmbeddedLoading(false);
        })
        .catch((cause) => {
          if (cancelled) return;
          if (attempt < 1) {
            window.setTimeout(() => loadEmbedded(attempt + 1), 600);
            return;
          }
          console.warn("Subtitle probe failed", cause);
          setEmbeddedError("Couldn't read embedded subtitle tracks.");
          setEmbeddedLoading(false);
        });
    };
    loadEmbedded(0);

    if (api.findSidecarSubtitles) {
      api
        .findSidecarSubtitles(filePath)
        .then((sidecars) => {
          if (cancelled || !sidecars.length) return;
          const loaded: SubTrack[] = sidecars.map((sc, idx) => {
            const rawVtt = bufferToVttText(sc.buffer);
            const shifted = shiftVttTimestamps(rawVtt, effectiveSubOffset);
            return {
              id: `sidecar-subtitle-${idx}-${sc.name}`,
              label: sc.name.replace(/\.(srt|vtt)$/i, ""),
              rawVtt,
              url: vttTextToUrl(shifted),
              lang: sc.lang || undefined,
            };
          });
          setSubs((cur) => [...cur, ...loaded]);
          setActiveSub((cur) => cur ?? loaded[0]?.id ?? null);
        })
        .catch(() => {
          /* non-fatal */
        });
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media.filePath]);

  // Auto-hide controls
  const bumpUi = useCallback(() => {
    setShowUi(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !openMenu && !showShortcuts) {
        setShowUi(false);
      }
    }, 2600);
  }, [openMenu, showShortcuts]);

  useEffect(() => {
    bumpUi();
  }, [bumpUi]);

  // Fullscreen & PiP listeners
  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onEnterPip = () => setPipActive(true);
    const onLeavePip = () => setPipActive(false);
    v.addEventListener("enterpictureinpicture", onEnterPip);
    v.addEventListener("leavepictureinpicture", onLeavePip);
    return () => {
      v.removeEventListener("enterpictureinpicture", onEnterPip);
      v.removeEventListener("leavepictureinpicture", onLeavePip);
    };
  }, []);

  useEffect(() => {
    const element = controlsRef.current;
    if (!element) return;
    const measure = () => setControlsHeight(element.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [embedded]);

  // Capture a compact thumbnail for Library history once per video
  const captureThumbnail = useCallback((): string | undefined => {
    const v = videoRef.current;
    if (!v || v.videoWidth === 0 || v.videoHeight === 0) return undefined;
    if (capturedThumbFor.current === media.id) return undefined;
    try {
      const targetW = 320;
      const targetH = Math.max(120, Math.round((v.videoHeight / v.videoWidth) * targetW));
      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      ctx.drawImage(v, 0, 0, targetW, targetH);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.65);
      capturedThumbFor.current = media.id;
      return dataUrl;
    } catch {
      return undefined;
    }
  }, [media.id]);

  // Persist watch progress every 4s and on pause/close
  const saveProgress = useCallback(() => {
    const v = videoRef.current;
    if (!v || effectiveDuration <= 0) return;
    const absTime = transcodeMode ? transcodeOffset + (v.currentTime || 0) : v.currentTime;
    const thumb = absTime > 1 ? captureThumbnail() : undefined;
    upsertHistory({
      id: media.id,
      name: media.name,
      size: media.size,
      duration: effectiveDuration,
      progress: Math.min(1, Math.max(0, absTime / effectiveDuration)),
      lastPlayed: Date.now(),
      filePath: media.filePath,
      thumbnail: thumb,
    });
  }, [media, effectiveDuration, transcodeMode, transcodeOffset, captureThumbnail]);

  useEffect(() => {
    const t = window.setInterval(saveProgress, 4000);
    return () => {
      window.clearInterval(t);
      saveProgress();
    };
  }, [saveProgress]);

  const toggleFullscreen = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (!document.fullscreenElement) void el.requestFullscreen?.().catch(() => {});
    else void document.exitFullscreen?.().catch(() => {});
  }, []);

  const togglePip = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !document.pictureInPictureEnabled) {
      flashOsd("PiP not supported");
      return;
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await v.requestPictureInPicture();
      }
    } catch {
      flashOsd("Could not toggle PiP");
    }
  }, [flashOsd]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  }, []);

  const takeScreenshot = useCallback(() => {
    const v = videoRef.current;
    if (!v || v.videoWidth === 0 || v.videoHeight === 0) {
      flashOsd("No video frame to capture");
      return;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      const stem = media.name.replace(/\.[^.]+$/, "");
      const absTime = transcodeMode ? transcodeOffset + v.currentTime : v.currentTime;
      const stamp = fmt(absTime).replace(/:/g, "-");
      a.href = url;
      a.download = `${stem}-${stamp}.png`;
      a.click();
      flashOsd("Screenshot saved");
    } catch {
      flashOsd("Could not capture frame");
    }
  }, [media.name, transcodeMode, transcodeOffset, flashOsd]);

  const cycleFitMode = useCallback(() => {
    const idx = FIT_MODES.findIndex((m) => m.value === prefs.fitMode);
    const next = FIT_MODES[(idx + 1) % FIT_MODES.length];
    patchPrefs({ fitMode: next.value });
    flashOsd(`Aspect: ${next.label}`);
  }, [prefs.fitMode, patchPrefs, flashOsd]);

  const changeRate = useCallback(
    (nextRate: number) => {
      const clamped = Math.min(3, Math.max(0.25, Math.round(nextRate * 100) / 100));
      const v = videoRef.current;
      if (v) v.playbackRate = clamped;
      patchPrefs({ rate: clamped });
      flashOsd(`Speed ${clamped}×`);
    },
    [patchPrefs, flashOsd],
  );

  const changeVolume = useCallback(
    (nextVol: number) => {
      const clamped = Math.min(2, Math.max(0, Math.round(nextVol * 100) / 100));
      patchPrefs({ volume: clamped, muted: clamped === 0 });
      flashOsd(`Volume ${Math.round(clamped * 100)}%`);
    },
    [patchPrefs, flashOsd],
  );

  const adjustSubDelay = useCallback(
    (delta: number) => {
      setSubDelay((cur) => {
        const next = Math.min(10, Math.max(-10, Math.round((cur + delta) * 10) / 10));
        flashOsd(`Subtitle sync ${next >= 0 ? "+" : ""}${next.toFixed(1)}s`);
        return next;
      });
    },
    [flashOsd],
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const v = videoRef.current;
      if (!v) return;
      const target = e.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      if (key === "Escape") {
        setOpenMenu(null);
        setShowShortcuts(false);
        return;
      }
      if (key === "?") {
        e.preventDefault();
        setShowShortcuts((s) => !s);
        return;
      }
      if (key === " " || key === "k") {
        e.preventDefault();
        togglePlay();
      } else if (key === "ArrowRight") {
        e.preventDefault();
        seekBy(5);
      } else if (key === "ArrowLeft") {
        e.preventDefault();
        seekBy(-5);
      } else if (key === "l") {
        e.preventDefault();
        seekBy(10);
      } else if (key === "j") {
        e.preventDefault();
        seekBy(-10);
      } else if (key === "." && v.paused && !transcodeMode) {
        e.preventDefault();
        commitSeek(v.currentTime + 1 / 30);
        setTime(Math.min(effectiveDuration || Infinity, v.currentTime + 1 / 30));
        flashOsd("+1 frame");
      } else if (key === "," && v.paused && !transcodeMode) {
        e.preventDefault();
        commitSeek(v.currentTime - 1 / 30);
        setTime(Math.max(0, v.currentTime - 1 / 30));
        flashOsd("-1 frame");
      } else if (key === "ArrowUp") {
        e.preventDefault();
        changeVolume(prefs.volume + 0.05);
      } else if (key === "ArrowDown") {
        e.preventDefault();
        changeVolume(prefs.volume - 0.05);
      } else if (key === "m") {
        const nextMuted = !prefs.muted;
        patchPrefs({ muted: nextMuted });
        flashOsd(nextMuted ? "Muted" : `Volume ${Math.round(prefs.volume * 100)}%`);
      } else if (key === "f") {
        toggleFullscreen();
      } else if (key === "p") {
        void togglePip();
      } else if (key === "s") {
        takeScreenshot();
      } else if (key === "a") {
        cycleFitMode();
      } else if (key === "r") {
        const nextLoop = !prefs.loop;
        patchPrefs({ loop: nextLoop });
        flashOsd(nextLoop ? "Loop: On" : "Loop: Off");
      } else if (key === "]") {
        const idx = SPEEDS.findIndex((s) => s >= prefs.rate);
        const next = SPEEDS[Math.min(SPEEDS.length - 1, (idx < 0 ? 3 : idx) + 1)];
        changeRate(next);
      } else if (key === "[") {
        const idx = SPEEDS.findIndex((s) => s >= prefs.rate);
        const next = SPEEDS[Math.max(0, (idx < 0 ? 3 : idx) - 1)];
        changeRate(next);
      } else if (key === "g") {
        adjustSubDelay(-0.1);
      } else if (key === "h") {
        adjustSubDelay(0.1);
      } else if (key === "c") {
        if (activeSub) {
          setActiveSub(null);
          flashOsd("Subtitles: Off");
        } else if (subs.length > 0) {
          setActiveSub(subs[0].id);
          flashOsd(`Subtitles: ${subs[0].label}`);
        } else if (subtitleTracks.length > 0) {
          setActiveSub(subtitleTracks[0].id);
          flashOsd(`Subtitles: ${subtitleTracks[0].label}`);
        }
      } else if (/^[0-9]$/.test(key) && effectiveDuration > 0) {
        const pct = Number(key) * 10;
        const target = (effectiveDuration * pct) / 100;
        pendingSeekTargetRef.current = target;
        setTime(target);
        commitSeek(target);
        flashOsd(`Jump to ${pct}%`);
      } else {
        return;
      }
      bumpUi();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    bumpUi,
    prefs.volume,
    prefs.muted,
    prefs.rate,
    prefs.loop,
    activeSub,
    subs,
    subtitleTracks,
    effectiveDuration,
    transcodeMode,
    seekBy,
    commitSeek,
    togglePlay,
    toggleFullscreen,
    togglePip,
    takeScreenshot,
    cycleFitMode,
    changeRate,
    changeVolume,
    adjustSubDelay,
    patchPrefs,
    flashOsd,
  ]);

  // Close open menus when clicking elsewhere
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.("[data-player-menu]")) setOpenMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenu]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
      if (osdTimer.current) window.clearTimeout(osdTimer.current);
      if (seekCommitTimerRef.current) window.clearTimeout(seekCommitTimerRef.current);
      if (deltaResetTimerRef.current) window.clearTimeout(deltaResetTimerRef.current);
    };
  }, []);

  function onLoaded() {
    const v = videoRef.current;
    if (!v) return;
    setBuffering(false);
    if (Number.isFinite(v.duration) && v.duration > 0) {
      setDuration(v.duration);
    }
    v.playbackRate = prefs.rate;
    applyAudioVolume(prefs.volume, prefs.muted);

    // Sound with no picture (e.g. HEVC/10-bit in MP4) -> auto-fallback to live FFmpeg transcode
    if (v.videoWidth === 0 && v.videoHeight === 0 && media.filePath) {
      if (!transcodeMode) {
        setTranscodeMode(true);
        setForceEncode(true);
        setTranscodeOffset(startAt > 0 ? startAt : 0);
        return;
      } else if (!forceEncode) {
        setForceEncode(true);
        return;
      }
    }

    if (!transcodeMode && initializedMediaId.current !== media.id) {
      initializedMediaId.current = media.id;
      if (Number.isFinite(startAt) && startAt > 0 && v.duration > 0) {
        const resumeTime = Math.min(startAt, Math.max(0, v.duration - 0.25));
        v.currentTime = resumeTime;
        setTime(resumeTime);
      }
    }

    if (transcodeMode) {
      pendingSeekTargetRef.current = null;
      if (shouldAutoPlayRef.current) {
        void v.play().catch(() => {});
      }
    }

    refreshNativeAudioTracks();
    refreshSubtitleTracks();
  }

  function handleVideoError(video: HTMLVideoElement) {
    if (!video.src) return;
    // Automatic fallback to universal FFmpeg transcode on desktop
    if (media.filePath) {
      if (!transcodeMode) {
        setPlaybackError("");
        setTranscodeMode(true);
        setTranscodeOffset(time > 0 ? time : startAt > 0 ? startAt : 0);
        return;
      }
      if (!forceEncode) {
        setPlaybackError("");
        setForceEncode(true);
        return;
      }
    }
    setBuffering(false);
    const code = video.error?.code;
    if (code === 2) {
      setPlaybackError("A read error interrupted playback. Check the file and try again.");
    } else if (code === 1) {
      setPlaybackError("Playback was cancelled.");
    } else {
      setPlaybackError(
        media.filePath
          ? "This video could not be decoded. The file may be corrupted or DRM-protected."
          : "This format isn't natively supported in the web browser. Open it in the AetherPlay desktop app for universal format playback.",
      );
    }
  }

  function refreshNativeAudioTracks() {
    const v = videoRef.current as (HTMLVideoElement & { audioTracks?: AudioTrackList }) | null;
    if (!v?.audioTracks) {
      setNativeAudioTracks([]);
      return;
    }
    const tracks = Array.from(v.audioTracks);
    setNativeAudioTracks(
      tracks.map((track, index) => ({
        id: String(index),
        label: track.label || `Audio ${index + 1}`,
        lang: track.language || "",
      })),
    );
    const enabled = tracks.findIndex((track) => track.enabled);
    setActiveNativeAudio(enabled >= 0 ? String(enabled) : null);
  }

  function refreshSubtitleTracks() {
    const v = videoRef.current;
    if (!v) return;
    setSubtitleTracks(
      Array.from(v.textTracks)
        .map((track, index) => ({ track, index }))
        .filter(({ track }) => track.kind === "subtitles" || track.kind === "captions")
        .map(({ track, index }) => ({
          id: track.id || `text-track-${index}`,
          label: track.label || track.language || `Subtitle ${index + 1}`,
          lang: track.language || "",
        })),
    );
  }

  const refreshCaptionText = useCallback(() => {
    const video = videoRef.current;
    if (!video || !activeSub) {
      setCaptionText((cur) => (cur ? "" : cur));
      return;
    }
    const selectedElement = subtitleElements.current.get(activeSub);
    const tracks = Array.from(video.textTracks);
    const selectedTrack =
      selectedElement?.track ||
      tracks.find((track, index) => (track.id || `text-track-${index}`) === activeSub);
    const text = selectedTrack?.activeCues
      ? Array.from(selectedTrack.activeCues)
          .map((cue) => {
            const vttCue = cue as VTTCue;
            return typeof vttCue.getCueAsHTML === "function"
              ? vttCue.getCueAsHTML().textContent || ""
              : "text" in cue
                ? (cue as { text: string }).text
                : "";
          })
          .filter(Boolean)
          .join("\n")
      : "";
    setCaptionText((current) => (current === text ? current : text));
  }, [activeSub]);

  useEffect(() => {
    const v = videoRef.current as (HTMLVideoElement & { audioTracks?: AudioTrackList }) | null;
    const audio = v?.audioTracks;
    const text = v?.textTracks;
    if (!audio && !text) return;
    const update = () => {
      refreshNativeAudioTracks();
      refreshSubtitleTracks();
      refreshCaptionText();
    };
    audio?.addEventListener("addtrack", update);
    audio?.addEventListener("removetrack", update);
    audio?.addEventListener("change", update);
    text?.addEventListener("addtrack", update);
    text?.addEventListener("removetrack", update);
    const textTracks = Array.from(text || []);
    textTracks.forEach((track) => track.addEventListener("cuechange", refreshCaptionText));
    return () => {
      audio?.removeEventListener("addtrack", update);
      audio?.removeEventListener("removetrack", update);
      audio?.removeEventListener("change", update);
      text?.removeEventListener("addtrack", update);
      text?.removeEventListener("removetrack", update);
      textTracks.forEach((track) => track.removeEventListener("cuechange", refreshCaptionText));
    };
  }, [src, activeSub, trackTick, refreshCaptionText]);

  function selectNativeAudio(id: string) {
    const v = videoRef.current as (HTMLVideoElement & { audioTracks?: AudioTrackList }) | null;
    if (!v?.audioTracks) return;
    for (let i = 0; i < v.audioTracks.length; i++) v.audioTracks[i].enabled = String(i) === id;
    setActiveNativeAudio(id);
  }

  function selectProbedAudio(streamIndex: number, label: string) {
    if (!media.filePath) return;
    const v = videoRef.current;
    const currentAbs = v
      ? transcodeMode
        ? transcodeOffset + (v.currentTime || 0)
        : v.currentTime
      : time;
    shouldAutoPlayRef.current = v ? !v.paused || playing : true;
    setSelectedAudioStream(streamIndex);
    setTranscodeMode(true);
    setTranscodeOffset(currentAbs);
    flashOsd(`Audio: ${label}`);
  }

  const addSubtitleFile = useCallback(
    async (f: File) => {
      try {
        const rawVtt = await fileToVttText(f);
        const shifted = shiftVttTimestamps(rawVtt, effectiveSubOffset);
        const url = vttTextToUrl(shifted);
        const id = `external-subtitle-${Date.now()}`;
        setSubtitleError("");
        const lang = /\.([a-z]{2,3})\.(srt|vtt)$/i.exec(f.name)?.[1]?.toLowerCase();
        const label = f.name.replace(/\.(srt|vtt)$/i, "");
        setSubs((s) => [...s, { id, label, rawVtt, url, lang }]);
        setActiveSub(id);
        setOpenMenu(null);
        flashOsd(`Loaded subtitle: ${label}`);
      } catch {
        setSubtitleError("Could not read that subtitle file.");
      }
    },
    [effectiveSubOffset, flashOsd],
  );

  async function onAddSub(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    await addSubtitleFile(f);
    e.target.value = "";
  }

  async function selectEmbeddedSubtitle(track: EmbeddedSubtitle) {
    if (!track.supported) return;
    const id = `embedded-subtitle-${track.streamIndex}`;
    const existing = subs.find((subtitle) => subtitle.id === id);
    if (existing) {
      setActiveSub(existing.id);
      setOpenMenu(null);
      return;
    }
    const filePath = media.filePath;
    const extract = window.electronAPI?.media.extractSubtitle;
    if (!filePath || !extract) return;
    setExtractingSubtitle(track.streamIndex);
    setSubtitleError("");
    try {
      const rawVtt = await extract(filePath, track.streamIndex);
      const shifted = shiftVttTimestamps(rawVtt, effectiveSubOffset);
      const url = vttTextToUrl(shifted);
      setSubs((current) => [
        ...current,
        { id, label: track.label, rawVtt, url, lang: track.lang || undefined },
      ]);
      setActiveSub(id);
      setOpenMenu(null);
    } catch (cause) {
      setSubtitleError(
        cause instanceof Error ? cause.message : "Could not load this subtitle track.",
      );
    } finally {
      setExtractingSubtitle(null);
    }
  }

  const visibleNativeSubs = useMemo(
    () => subtitleTracks.filter((track) => !subs.some((subtitle) => subtitle.id === track.id)),
    [subtitleTracks, subs],
  );
  const visibleExternalSubs = useMemo(
    () =>
      subs.filter(
        (subtitle) =>
          !embeddedSubs.some((track) => subtitle.id === `embedded-subtitle-${track.streamIndex}`),
      ),
    [subs, embeddedSubs],
  );

  // Ensure only one text track is active at a time
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const tracks = v.textTracks;
    for (const [id, element] of subtitleElements.current) {
      if (element.track) element.track.mode = activeSub === id ? "hidden" : "disabled";
    }
    const managedIds = new Set(subtitleElements.current.keys());
    for (let i = 0; i < tracks.length; i++) {
      if (tracks[i].kind !== "subtitles" && tracks[i].kind !== "captions") continue;
      const trackId = tracks[i].id || `text-track-${i}`;
      if (managedIds.has(trackId)) continue;
      tracks[i].mode = activeSub === trackId ? "hidden" : "disabled";
    }
    window.requestAnimationFrame(refreshCaptionText);
  }, [activeSub, subtitleTracks, subs, trackTick, refreshCaptionText]);

  const videoFitStyle = useMemo<React.CSSProperties>(() => {
    if (prefs.fitMode === "cover") return { objectFit: "cover" };
    if (prefs.fitMode === "fill") return { objectFit: "fill" };
    if (prefs.fitMode === "16:9" || prefs.fitMode === "4:3" || prefs.fitMode === "21:9") {
      return {
        objectFit: "fill",
        aspectRatio: prefs.fitMode.replace(":", " / "),
        maxWidth: "100%",
        maxHeight: "100%",
        margin: "auto",
      };
    }
    return { objectFit: "contain" };
  }, [prefs.fitMode]);

  const progressPct = effectiveDuration > 0 ? Math.min(100, (time / effectiveDuration) * 100) : 0;
  const absBuffered = transcodeMode ? transcodeOffset + bufferedEnd : bufferedEnd;
  const bufferedPct =
    effectiveDuration > 0 ? Math.min(100, (absBuffered / effectiveDuration) * 100) : 0;

  const probedAudioTracks = probe?.audioTracks || [];

  return (
    <div
      ref={wrapRef}
      onMouseMove={bumpUi}
      onDragOver={(e) => {
        e.preventDefault();
        setSubDropActive(true);
      }}
      onDragLeave={() => setSubDropActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setSubDropActive(false);
        const dropped = Array.from(e.dataTransfer.files);
        const subFile = dropped.find((f) => /\.(srt|vtt)$/i.test(f.name));
        if (subFile) {
          void addSubtitleFile(subFile);
        }
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) togglePlay();
      }}
      className={`glass-player relative w-full ${embedded ? "glass-player-embedded" : "h-[100dvh]"} bg-black overflow-hidden select-none flex items-center justify-center`}
      style={{ cursor: showUi ? "default" : "none" }}
    >
      <video
        ref={videoRef}
        src={src || undefined}
        preload="auto"
        loop={!transcodeMode && prefs.loop}
        className="w-full h-full"
        style={videoFitStyle}
        onClick={togglePlay}
        onDoubleClick={toggleFullscreen}
        onLoadedMetadata={onLoaded}
        onCanPlay={() => setBuffering(false)}
        onWaiting={() => setBuffering(true)}
        onPlaying={() => setBuffering(false)}
        onProgress={(e) => {
          const v = e.currentTarget;
          if (v.buffered.length > 0) {
            setBufferedEnd(v.buffered.end(v.buffered.length - 1));
          }
        }}
        onSeeked={(e) => {
          const v = e.currentTarget;
          if (!transcodeMode) {
            if (
              pendingSeekTargetRef.current !== null &&
              !seekCommitTimerRef.current &&
              Math.abs(v.currentTime - pendingSeekTargetRef.current) > 0.75
            ) {
              const nextTarget = pendingSeekTargetRef.current;
              pendingSeekTargetRef.current = null;
              commitSeek(nextTarget);
              return;
            }
            if (!seekCommitTimerRef.current) {
              pendingSeekTargetRef.current = null;
            }
            if (!isScrubbingRef.current) {
              setTime(v.currentTime);
            }
          }
          if (activeSub) refreshCaptionText();
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          const absTime = transcodeMode ? transcodeOffset + v.currentTime : v.currentTime;
          if (abStart !== null && abEnd !== null && abEnd > abStart && absTime >= abEnd) {
            commitSeek(abStart);
            return;
          }
          if (!isScrubbingRef.current && pendingSeekTargetRef.current === null && !v.seeking) {
            setTime(absTime);
          }
          if (activeSub) refreshCaptionText();
        }}
        onPlay={() => {
          setPlaying(true);
          setBuffering(false);
          bumpUi();
        }}
        onPause={() => {
          setPlaying(false);
          setShowUi(true);
          saveProgress();
        }}
        onEnded={() => {
          saveProgress();
          if (prefs.loop) {
            if (transcodeMode) {
              shouldAutoPlayRef.current = true;
              setTranscodeOffset(0);
              setTime(0);
            }
            return;
          }
          if (prefs.autoAdvance && hasNext && onSelectIndex) {
            onSelectIndex(currentIndex + 1);
          }
        }}
        onError={(e) => handleVideoError(e.currentTarget)}
        onRateChange={(e) => {
          if (e.currentTarget.playbackRate !== prefs.rate) {
            patchPrefs({ rate: e.currentTarget.playbackRate });
          }
        }}
        crossOrigin="anonymous"
      >
        {subs.map((s) => (
          <track
            key={s.id}
            ref={(element) => {
              if (element) {
                subtitleElements.current.set(s.id, element);
                element.track.mode = activeSub === s.id ? "hidden" : "disabled";
                if (!element.dataset.bound) {
                  element.dataset.bound = "1";
                  element.addEventListener("load", () => setTrackTick((n) => n + 1));
                }
              } else {
                subtitleElements.current.delete(s.id);
              }
            }}
            id={s.id}
            kind="subtitles"
            srcLang={s.lang || "und"}
            label={s.label}
            src={s.url}
            onError={() => setSubtitleError(`Could not load subtitle track: ${s.label}`)}
          />
        ))}
      </video>

      {/* Drag-and-drop subtitle overlay */}
      {subDropActive && (
        <div className="pointer-events-none absolute inset-4 z-50 rounded-2xl border-2 border-dashed border-primary bg-black/60 backdrop-blur-sm flex items-center justify-center text-sm font-medium">
          Drop .srt or .vtt subtitle file to load
        </div>
      )}

      {/* Soft vignette */}
      <div
        className="pointer-events-none absolute inset-0 transition-opacity duration-500"
        style={{
          opacity: showUi ? 1 : 0,
          background:
            "linear-gradient(180deg, oklch(0 0 0 / 55%) 0%, transparent 22%, transparent 60%, oklch(0 0 0 / 72%) 100%)",
        }}
      />

      {/* Buffering / live transcode indicator */}
      {buffering && !playbackError && (
        <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-30 glass-strong rounded-full px-4 py-2 flex items-center gap-2.5 text-xs font-medium">
          <span className="w-3.5 h-3.5 rounded-full border-2 border-primary border-t-transparent animate-spin" />
          <span>{transcodeMode ? "Decoding stream…" : "Buffering…"}</span>
        </div>
      )}

      {/* OSD feedback pill */}
      {osdMessage && (
        <div className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-50 glass-strong rounded-full px-4 py-1.5 text-xs font-semibold tracking-wide text-foreground shadow-lg">
          {osdMessage}
        </div>
      )}

      {/* Top bar */}
      <div
        className={`absolute top-0 inset-x-0 p-4 flex items-center gap-3 transition-all duration-300 z-20 ${
          showUi ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-2 pointer-events-none"
        }`}
      >
        <button
          onClick={() => {
            void window.electronAPI?.media.stopTranscode?.();
            onClose();
          }}
          className="glass rounded-full p-2 hover:bg-[oklch(1_0_0_/_18%)] transition"
          aria-label="Back"
          title="Close player"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="glass rounded-2xl px-4 py-2 max-w-[55%] truncate text-sm font-medium">
          {media.name}
        </div>
        {transcodeMode && (
          <span
            className="hidden sm:inline-flex items-center glass rounded-full px-2.5 py-1 text-[10px] font-medium text-primary"
            title="Live FFmpeg compatibility stream"
          >
            {probe?.canCopyVideo && !forceEncode ? "Direct Remux" : "Live Decode"}
          </span>
        )}
        {playlist.length > 1 && (
          <div className="glass rounded-full px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
            {currentIndex + 1} / {playlist.length}
          </div>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <button
            onClick={takeScreenshot}
            className="glass rounded-full p-2 hover:bg-[oklch(1_0_0_/_18%)] transition"
            aria-label="Capture screenshot"
            title="Screenshot (S)"
          >
            <Camera className="w-4 h-4" />
          </button>
          <button
            onClick={() => void togglePip()}
            className={`glass rounded-full p-2 transition ${
              pipActive
                ? "text-primary bg-[oklch(0.78_0.16_200_/_20%)]"
                : "hover:bg-[oklch(1_0_0_/_18%)]"
            }`}
            aria-label="Picture in Picture"
            title="Picture-in-Picture (P)"
          >
            <PictureInPicture2 className="w-4 h-4" />
          </button>
          <button
            onClick={() => setShowShortcuts((s) => !s)}
            className={`glass rounded-full p-2 transition ${
              showShortcuts
                ? "text-primary bg-[oklch(0.78_0.16_200_/_20%)]"
                : "hover:bg-[oklch(1_0_0_/_18%)]"
            }`}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
          >
            <Keyboard className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Keyboard shortcuts modal */}
      {showShortcuts && (
        <div
          className="absolute inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowShortcuts(false)}
        >
          <div
            className="glass-strong rounded-2xl p-5 w-full max-w-md text-sm space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-base">Keyboard Shortcuts</h2>
              <button
                onClick={() => setShowShortcuts(false)}
                className="p-1.5 rounded-lg hover:bg-white/10"
                aria-label="Close shortcuts"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
              {[
                ["Space / K", "Play / Pause"],
                ["← / →", "Seek -5s / +5s"],
                ["J / L", "Seek -10s / +10s"],
                [", / .", "Step frame (paused)"],
                ["↑ / ↓", "Volume ±5% (to 200%)"],
                ["M", "Mute / Unmute"],
                ["F / Dbl-Click", "Fullscreen"],
                ["P", "Picture-in-Picture"],
                ["[ / ]", "Speed down / up"],
                ["C", "Toggle subtitles"],
                ["G / H", "Subtitle sync -/+0.1s"],
                ["A", "Cycle aspect ratio"],
                ["R", "Toggle video loop"],
                ["S", "Capture screenshot"],
                ["0 – 9", "Jump to 0% – 90%"],
                ["?", "Show / hide help"],
              ].map(([k, desc]) => (
                <div key={k} className="flex items-center justify-between gap-2">
                  <kbd className="px-1.5 py-0.5 rounded bg-white/10 font-mono text-[11px] shrink-0">
                    {k}
                  </kbd>
                  <span className="text-muted-foreground truncate">{desc}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Playback error */}
      {playbackError && (
        <div
          role="alert"
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-40 max-w-[min(90%,28rem)] glass-strong rounded-2xl px-5 py-4 text-center text-sm"
        >
          {playbackError}
        </div>
      )}

      {/* Center play hint */}
      {!playing && !buffering && !playbackError && !showShortcuts && (
        <button
          onClick={togglePlay}
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 glass-strong rounded-full p-6 glow-primary hover:scale-105 transition z-10"
          aria-label="Play"
        >
          <Play className="w-10 h-10 fill-current" />
        </button>
      )}

      {/* Bottom controls */}
      <div
        ref={controlsRef}
        className={`glass-player-bottom absolute bottom-0 inset-x-0 p-4 transition-all duration-300 z-20 ${
          showUi ? "opacity-100 translate-y-0" : "opacity-0 translate-y-3 pointer-events-none"
        }`}
      >
        <div className="glass glass-player-control-panel rounded-2xl p-3 sm:p-4 space-y-3">
          {/* Seek bar with buffered indicator & A-B loop range */}
          <div className="flex items-center gap-3">
            <span className="text-xs tabular-nums text-muted-foreground w-12 text-right">
              {fmt(time)}
            </span>
            <div className="relative flex-1 flex items-center">
              {abStart !== null && effectiveDuration > 0 && (
                <div
                  className="pointer-events-none absolute top-1/2 -translate-y-1/2 h-2 rounded-full bg-amber-400/70 z-10"
                  style={{
                    left: `${(abStart / effectiveDuration) * 100}%`,
                    width:
                      abEnd !== null && abEnd > abStart
                        ? `${((abEnd - abStart) / effectiveDuration) * 100}%`
                        : "4px",
                  }}
                />
              )}
              <input
                type="range"
                className="player-range w-full relative z-20"
                min={0}
                max={effectiveDuration || 0}
                step={0.1}
                value={Math.min(time, effectiveDuration || time)}
                onPointerDown={() => {
                  isScrubbingRef.current = true;
                }}
                onChange={(e) => {
                  const nextTime = parseFloat(e.target.value);
                  setTime(nextTime);
                  pendingSeekTargetRef.current = nextTime;
                  if (seekCommitTimerRef.current) window.clearTimeout(seekCommitTimerRef.current);
                  if (!isScrubbingRef.current) {
                    commitSeek(nextTime);
                  } else if (!transcodeMode) {
                    seekCommitTimerRef.current = window.setTimeout(() => {
                      seekCommitTimerRef.current = null;
                      commitSeek(nextTime);
                    }, 80);
                  }
                }}
                onPointerUp={(e) => {
                  isScrubbingRef.current = false;
                  if (seekCommitTimerRef.current) {
                    window.clearTimeout(seekCommitTimerRef.current);
                    seekCommitTimerRef.current = null;
                  }
                  const nextTime = parseFloat((e.target as HTMLInputElement).value);
                  pendingSeekTargetRef.current = nextTime;
                  commitSeek(nextTime);
                }}
                onPointerCancel={() => {
                  isScrubbingRef.current = false;
                }}
                style={{
                  background: `linear-gradient(to right, var(--primary) 0%, var(--primary) ${progressPct}%, oklch(1 0 0 / 32%) ${progressPct}%, oklch(1 0 0 / 32%) ${Math.max(progressPct, bufferedPct)}%, oklch(1 0 0 / 16%) ${Math.max(progressPct, bufferedPct)}%, oklch(1 0 0 / 16%) 100%)`,
                }}
              />
            </div>
            <span className="text-xs tabular-nums text-muted-foreground w-12">
              {fmt(effectiveDuration)}
            </span>
          </div>

          {/* Control buttons */}
          <div className="flex items-center gap-1 sm:gap-1.5 flex-wrap">
            {playlist.length > 1 && (
              <IconBtn
                onClick={() => hasPrev && onSelectIndex?.(currentIndex - 1)}
                label="Previous video"
                disabled={!hasPrev}
              >
                <ChevronLeft className="w-5 h-5" />
              </IconBtn>
            )}
            <IconBtn onClick={() => seekBy(-10)} label="-10s (J)">
              <SkipBack className="w-5 h-5" />
            </IconBtn>
            <IconBtn onClick={togglePlay} label={playing ? "Pause (Space)" : "Play (Space)"} primary>
              {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 fill-current" />}
            </IconBtn>
            <IconBtn onClick={() => seekBy(10)} label="+10s (L)">
              <SkipForward className="w-5 h-5" />
            </IconBtn>
            {playlist.length > 1 && (
              <IconBtn
                onClick={() => hasNext && onSelectIndex?.(currentIndex + 1)}
                label="Next video"
                disabled={!hasNext}
              >
                <ChevronRight className="w-5 h-5" />
              </IconBtn>
            )}

            {/* Volume + 200% Boost */}
            <div className="flex items-center gap-1.5 ml-1">
              <IconBtn onClick={() => patchPrefs({ muted: !prefs.muted })} label="Mute (M)">
                {prefs.muted || prefs.volume === 0 ? (
                  <VolumeX className="w-5 h-5" />
                ) : prefs.volume < 0.5 ? (
                  <Volume1 className="w-5 h-5" />
                ) : (
                  <Volume2 className="w-5 h-5" />
                )}
              </IconBtn>
              <input
                type="range"
                className="player-range glass-player-volume-range w-24"
                min={0}
                max={2}
                step={0.05}
                value={prefs.muted ? 0 : prefs.volume}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  patchPrefs({ volume: val, muted: val === 0 });
                }}
              />
              {!prefs.muted && prefs.volume > 1 && (
                <span className="hidden sm:inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 tabular-nums">
                  {Math.round(prefs.volume * 100)}%
                </span>
              )}
            </div>

            <div className="ml-auto flex items-center gap-1 sm:gap-1.5 relative">
              {/* Loop toggle */}
              <IconBtn
                onClick={() => {
                  const next = !prefs.loop;
                  patchPrefs({ loop: next });
                  flashOsd(next ? "Loop: On" : "Loop: Off");
                }}
                label={prefs.loop ? "Loop: On (R)" : "Loop: Off (R)"}
                active={prefs.loop}
              >
                <Repeat className="w-4 h-4" />
              </IconBtn>

              {/* Speed + A-B Repeat */}
              <Menu
                open={openMenu === "speed"}
                onOpenChange={(o) => setOpenMenu(o ? "speed" : null)}
                trigger={
                  <>
                    <Gauge className="w-4 h-4" />
                    <span className="text-xs font-semibold tabular-nums">{prefs.rate}×</span>
                  </>
                }
                label="Speed & A-B Loop"
              >
                <div className="grid grid-cols-2 gap-1 px-1 pb-2">
                  {SPEEDS.map((s) => (
                    <MenuItem
                      key={s}
                      active={prefs.rate === s}
                      onClick={() => {
                        changeRate(s);
                        setOpenMenu(null);
                      }}
                    >
                      {s}× {s === 1 && <span className="opacity-50 text-[11px]">Normal</span>}
                    </MenuItem>
                  ))}
                </div>
                <div className="border-t border-white/10 pt-2 px-2 pb-1 space-y-1.5">
                  <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
                    A-B Scene Loop
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => {
                        setAbStart(time);
                        if (abEnd !== null && abEnd <= time) setAbEnd(null);
                        flashOsd(`Loop A set (${fmt(time)})`);
                      }}
                      className="flex-1 text-xs py-1.5 px-2 rounded-lg bg-white/10 hover:bg-white/15 transition"
                    >
                      {abStart !== null ? `A: ${fmt(abStart)}` : "Set A"}
                    </button>
                    <button
                      onClick={() => {
                        if (abStart === null) setAbStart(0);
                        setAbEnd(time);
                        flashOsd(`Loop B set (${fmt(time)})`);
                      }}
                      className="flex-1 text-xs py-1.5 px-2 rounded-lg bg-white/10 hover:bg-white/15 transition"
                    >
                      {abEnd !== null ? `B: ${fmt(abEnd)}` : "Set B"}
                    </button>
                    {(abStart !== null || abEnd !== null) && (
                      <button
                        onClick={() => {
                          setAbStart(null);
                          setAbEnd(null);
                          flashOsd("A-B loop cleared");
                        }}
                        className="p-1.5 rounded-lg hover:bg-destructive/30 text-muted-foreground hover:text-destructive transition"
                        title="Clear A-B loop"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </Menu>

              {/* Aspect / Fit mode */}
              <Menu
                open={openMenu === "fit"}
                onOpenChange={(o) => setOpenMenu(o ? "fit" : null)}
                trigger={<Ratio className="w-4 h-4" />}
                label="Aspect Ratio"
              >
                {FIT_MODES.map((m) => (
                  <MenuItem
                    key={m.value}
                    active={prefs.fitMode === m.value}
                    onClick={() => {
                      patchPrefs({ fitMode: m.value });
                      flashOsd(`Aspect: ${m.label}`);
                      setOpenMenu(null);
                    }}
                  >
                    {m.label}
                  </MenuItem>
                ))}
              </Menu>

              {/* Subtitles + Sync */}
              <Menu
                open={openMenu === "subs"}
                onOpenChange={(o) => setOpenMenu(o ? "subs" : null)}
                trigger={<Captions className={`w-5 h-5 ${activeSub ? "text-primary" : ""}`} />}
                label="Subtitles"
              >
                <MenuItem
                  active={activeSub === null}
                  onClick={() => {
                    setActiveSub(null);
                    setOpenMenu(null);
                  }}
                >
                  Off
                </MenuItem>
                {embeddedLoading && (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    Looking for subtitle tracks…
                  </div>
                )}
                {embeddedError && (
                  <div className="px-3 py-2 text-xs text-destructive">{embeddedError}</div>
                )}
                {!embeddedLoading &&
                  !embeddedError &&
                  embeddedSubs.length + visibleNativeSubs.length + visibleExternalSubs.length ===
                    0 && (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      No subtitle tracks found. Drop or add a .srt / .vtt file.
                    </div>
                  )}
                {embeddedSubs.map((track) => (
                  <MenuItem
                    key={track.streamIndex}
                    active={activeSub === `embedded-subtitle-${track.streamIndex}`}
                    disabled={!track.supported || extractingSubtitle !== null}
                    onClick={() => void selectEmbeddedSubtitle(track)}
                  >
                    {extractingSubtitle === track.streamIndex ? "Loading subtitle…" : track.label}
                    {track.lang && <span className="opacity-60 text-xs"> ({track.lang})</span>}
                    {!track.supported && (
                      <span className="opacity-60 text-xs"> (image-based)</span>
                    )}
                  </MenuItem>
                ))}
                {visibleNativeSubs.map((track) => (
                  <MenuItem
                    key={track.id}
                    active={activeSub === track.id}
                    onClick={() => {
                      setActiveSub(track.id);
                      setOpenMenu(null);
                    }}
                  >
                    {track.label}{" "}
                    {track.lang && <span className="opacity-60 text-xs">({track.lang})</span>}
                  </MenuItem>
                ))}
                {visibleExternalSubs.map((track) => (
                  <MenuItem
                    key={track.id}
                    active={activeSub === track.id}
                    onClick={() => {
                      setActiveSub(track.id);
                      setOpenMenu(null);
                    }}
                  >
                    {track.label}
                  </MenuItem>
                ))}
                {subtitleError && (
                  <div className="px-3 py-2 text-xs text-destructive">{subtitleError}</div>
                )}

                {subs.length > 0 && (
                  <div className="border-t border-white/10 mt-1 pt-2 px-3 pb-2 space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">Sync delay (G / H)</span>
                      <span className="tabular-nums font-medium">
                        {subDelay >= 0 ? "+" : ""}
                        {subDelay.toFixed(1)}s
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => adjustSubDelay(-0.5)}
                        className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-xs"
                      >
                        -0.5s
                      </button>
                      <button
                        onClick={() => adjustSubDelay(-0.1)}
                        className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-xs"
                      >
                        -0.1s
                      </button>
                      <button
                        onClick={() => {
                          setSubDelay(0);
                          flashOsd("Subtitle sync reset");
                        }}
                        className="flex-1 py-1 rounded bg-white/10 hover:bg-white/15 text-xs"
                      >
                        Reset
                      </button>
                      <button
                        onClick={() => adjustSubDelay(0.1)}
                        className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-xs"
                      >
                        +0.1s
                      </button>
                      <button
                        onClick={() => adjustSubDelay(0.5)}
                        className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-xs"
                      >
                        +0.5s
                      </button>
                    </div>
                  </div>
                )}

                <button
                  onClick={() => subInputRef.current?.click()}
                  className="w-full text-left px-3 py-2 rounded-lg hover:bg-[oklch(1_0_0_/_10%)] flex items-center gap-2 text-sm border-t border-white/10 mt-1 pt-2"
                >
                  <Plus className="w-4 h-4" /> Add .srt / .vtt…
                </button>
                <input
                  ref={subInputRef}
                  type="file"
                  accept=".srt,.vtt,text/vtt"
                  className="hidden"
                  onChange={onAddSub}
                />
              </Menu>

              {/* Subtitle style */}
              <Menu
                open={openMenu === "substyle"}
                onOpenChange={(o) => setOpenMenu(o ? "substyle" : null)}
                trigger={<Type className="w-4 h-4" />}
                label="Subtitle Style"
              >
                <div className="w-64 px-3 pb-2 space-y-3 text-sm">
                  <label className="block">
                    <div className="flex justify-between text-xs mb-1">
                      <span>Font size</span>
                      <span className="tabular-nums opacity-70">{subStyle.fontSize}px</span>
                    </div>
                    <input
                      type="range"
                      className="player-range w-full"
                      min={12}
                      max={64}
                      step={1}
                      value={subStyle.fontSize}
                      onChange={(e) => patchSubStyle({ fontSize: Number(e.target.value) })}
                    />
                  </label>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs">Text color</span>
                    <input
                      type="color"
                      value={subStyle.textColor}
                      onChange={(e) => patchSubStyle({ textColor: e.target.value })}
                      className="h-7 w-10 rounded bg-transparent cursor-pointer"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs">Background color</span>
                    <input
                      type="color"
                      value={subStyle.bgColor}
                      onChange={(e) => patchSubStyle({ bgColor: e.target.value })}
                      className="h-7 w-10 rounded bg-transparent cursor-pointer"
                    />
                  </div>
                  <label className="block">
                    <div className="flex justify-between text-xs mb-1">
                      <span>Background opacity</span>
                      <span className="tabular-nums opacity-70">
                        {Math.round(subStyle.bgOpacity * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      className="player-range w-full"
                      min={0}
                      max={1}
                      step={0.05}
                      value={subStyle.bgOpacity}
                      onChange={(e) => patchSubStyle({ bgOpacity: Number(e.target.value) })}
                    />
                  </label>
                  <label className="block">
                    <div className="flex justify-between text-xs mb-1">
                      <span>Position (up / down)</span>
                      <span className="tabular-nums opacity-70">{subStyle.offset}px</span>
                    </div>
                    <input
                      type="range"
                      className="player-range w-full"
                      min={SUBTITLE_OFFSET_MIN}
                      max={SUBTITLE_OFFSET_MAX}
                      step={4}
                      value={subStyle.offset}
                      onChange={(e) => patchSubStyle({ offset: Number(e.target.value) })}
                    />
                  </label>
                  <div className="flex gap-4 text-xs">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={subStyle.bold}
                        onChange={(e) => patchSubStyle({ bold: e.target.checked })}
                      />
                      Bold
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={subStyle.outline}
                        onChange={(e) => patchSubStyle({ outline: e.target.checked })}
                      />
                      Outline
                    </label>
                  </div>
                  <button
                    onClick={() => setSubStyle(DEFAULT_SUBTITLE_STYLE)}
                    className="w-full text-left px-3 py-2 rounded-lg hover:bg-[oklch(1_0_0_/_10%)] text-sm border-t border-white/10 mt-1"
                  >
                    Reset to default
                  </button>
                </div>
              </Menu>

              {/* Audio tracks (FFmpeg-probed multi-track on desktop, native fallback in browser) */}
              <Menu
                open={openMenu === "audio"}
                onOpenChange={(o) => setOpenMenu(o ? "audio" : null)}
                trigger={<AudioLines className="w-5 h-5" />}
                label="Audio Tracks"
              >
                {probedAudioTracks.length > 0 ? (
                  probedAudioTracks.map((t) => (
                    <MenuItem
                      key={t.streamIndex}
                      active={selectedAudioStream === t.streamIndex}
                      onClick={() => {
                        selectProbedAudio(t.streamIndex, t.label);
                        setOpenMenu(null);
                      }}
                    >
                      {t.label}
                    </MenuItem>
                  ))
                ) : nativeAudioTracks.length > 0 ? (
                  nativeAudioTracks.map((t) => (
                    <MenuItem
                      key={t.id}
                      active={activeNativeAudio === t.id}
                      onClick={() => {
                        selectNativeAudio(t.id);
                        setOpenMenu(null);
                      }}
                    >
                      {t.label} {t.lang && <span className="opacity-60 text-xs">({t.lang})</span>}
                    </MenuItem>
                  ))
                ) : (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    Only one audio track in this file.
                  </div>
                )}
              </Menu>

              {/* Playlist / Queue */}
              {playlist.length > 0 && (
                <Menu
                  open={openMenu === "playlist"}
                  onOpenChange={(o) => setOpenMenu(o ? "playlist" : null)}
                  trigger={
                    <>
                      <ListVideo className="w-4 h-4" />
                      {playlist.length > 1 && (
                        <span className="text-xs font-semibold tabular-nums">
                          {playlist.length}
                        </span>
                      )}
                    </>
                  }
                  label="Queue"
                >
                  <div className="w-72 space-y-1">
                    <label className="flex items-center justify-between px-3 py-1.5 text-xs text-muted-foreground cursor-pointer">
                      <span>Auto-play next</span>
                      <input
                        type="checkbox"
                        checked={prefs.autoAdvance}
                        onChange={(e) => patchPrefs({ autoAdvance: e.target.checked })}
                      />
                    </label>
                    <div className="max-h-52 overflow-y-auto space-y-0.5">
                      {playlist.map((item, idx) => (
                        <div
                          key={`${item.id}-${idx}`}
                          className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
                            idx === currentIndex
                              ? "bg-[oklch(0.78_0.16_200_/_18%)] text-primary"
                              : "hover:bg-[oklch(1_0_0_/_10%)]"
                          }`}
                        >
                          <button
                            onClick={() => {
                              onSelectIndex?.(idx);
                              setOpenMenu(null);
                            }}
                            className="flex-1 min-w-0 text-left truncate"
                          >
                            {idx + 1}. {item.name}
                          </button>
                          {playlist.length > 1 && onRemoveFromPlaylist && (
                            <button
                              onClick={() => onRemoveFromPlaylist(idx)}
                              className="p-1 rounded hover:bg-destructive/30 hover:text-destructive opacity-70 hover:opacity-100"
                              aria-label="Remove from queue"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    {onAddVideos && (
                      <button
                        onClick={() => {
                          setOpenMenu(null);
                          onAddVideos();
                        }}
                        className="w-full text-left px-3 py-2 rounded-lg hover:bg-[oklch(1_0_0_/_10%)] flex items-center gap-2 text-xs border-t border-white/10 mt-1 pt-2"
                      >
                        <Plus className="w-3.5 h-3.5" /> Add videos to queue…
                      </button>
                    )}
                  </div>
                </Menu>
              )}

              <IconBtn onClick={toggleFullscreen} label="Fullscreen (F)">
                {fullscreen ? (
                  <Minimize2 className="w-5 h-5" />
                ) : (
                  <Maximize2 className="w-5 h-5" />
                )}
              </IconBtn>
            </div>
          </div>
        </div>
      </div>

      {/* Rendered captions */}
      {(captionText || openMenu === "substyle") && (
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-x-4 z-30 flex justify-center px-3 text-center whitespace-pre-line"
          style={{
            bottom: Math.max(
              8,
              (showUi ? controlsHeight + 12 : 32) +
                Math.min(SUBTITLE_OFFSET_MAX, Math.max(SUBTITLE_OFFSET_MIN, subStyle.offset)),
            ),
            transition: "bottom 250ms ease",
          }}
        >
          <span
            className="max-w-[90%] rounded px-3 py-1"
            style={{
              color: subStyle.textColor,
              background: hexToRgba(subStyle.bgColor, subStyle.bgOpacity),
              fontSize: subStyle.fontSize,
              fontWeight: subStyle.bold ? 600 : 400,
              lineHeight: 1.35,
              textShadow: subStyle.outline
                ? "0 0 2px #000, 0 1px 3px #000, 1px 0 2px #000, -1px 0 2px #000"
                : "none",
              fontFamily:
                '"Segoe UI", "Segoe UI Symbol", "Segoe UI Emoji", "Noto Sans", system-ui, sans-serif',
            }}
          >
            {captionText || "Subtitle preview"}
          </span>
        </div>
      )}
    </div>
  );
}

function IconBtn({
  children,
  onClick,
  label,
  primary,
  active,
  disabled,
}: {
  children: React.ReactNode;
  onClick: () => void;
  label: string;
  primary?: boolean;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`rounded-full p-2.5 transition active:scale-95 ${
        disabled
          ? "opacity-35 cursor-not-allowed"
          : primary
            ? "bg-primary text-primary-foreground hover:brightness-110 glow-primary"
            : active
              ? "bg-[oklch(0.78_0.16_200_/_20%)] text-primary"
              : "hover:bg-[oklch(1_0_0_/_12%)] text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function Menu({
  trigger,
  children,
  label,
  open,
  onOpenChange,
}: {
  trigger: React.ReactNode;
  children: React.ReactNode;
  label: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  return (
    <div className="relative" data-player-menu>
      <button
        onClick={() => onOpenChange(!open)}
        aria-label={label}
        title={label}
        className="rounded-full px-2.5 py-2 hover:bg-[oklch(1_0_0_/_12%)] transition flex items-center gap-1.5"
      >
        {trigger}
      </button>
      {open && (
        <div className="absolute bottom-full mb-2 right-0 min-w-[210px] max-w-[min(90vw,360px)] max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain glass-strong rounded-xl p-1.5 z-50">
          <div className="px-3 pt-1 pb-2 text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            {label}
          </div>
          {children}
        </div>
      )}
    </div>
  );
}

function MenuItem({
  children,
  active,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full text-left px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2 transition ${
        disabled
          ? "opacity-50 cursor-not-allowed"
          : active
            ? "bg-[oklch(0.78_0.16_200_/_18%)] text-primary"
            : "hover:bg-[oklch(1_0_0_/_10%)]"
      }`}
    >
      <span className="min-w-0 break-words">{children}</span>
      {active && <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />}
    </button>
  );
}
