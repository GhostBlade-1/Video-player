import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import {
  FilmIcon,
  FolderOpen,
  Play,
  Trash2,
  Clock,
  Sparkles,
  Home as HomeIcon,
  Library,
  Upload,
  Search,
} from "lucide-react";
import { GlassPlayer } from "@/components/GlassPlayer";
import { getHistory, removeHistory, clearHistory, type HistoryItem } from "@/lib/history";
import { getVideo, deleteVideo, clearVideos } from "@/lib/video-store";
import {
  fileToMediaItem,
  isElectron,
  payloadToMediaItem,
  type LocalVideoFile,
  type MediaItem,
} from "@/lib/electron-bridge";

const VIDEO_TYPES = "video/*,.mp4,.mkv,.webm,.mov,.avi,.m4v,.ogv,.wmv,.flv,.ts,.m2ts,.mpg,.mpeg,.3gp,.vob,.rmvb,.asf,.f4v";
const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|avi|m4v|ogv|wmv|flv|ts|m2ts|mpg|mpeg|3gp|vob|rmvb|asf|f4v)$/i;

type LibraryFilter = "all" | "in-progress" | "completed";

function formatDuration(sec?: number) {
  if (!sec || !Number.isFinite(sec)) return "";
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const s = Math.floor(sec % 60)
    .toString()
    .padStart(2, "0");
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function formatSize(bytes: number) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function Home() {
  const [page, setPage] = useState<"home" | "library">("home");
  const [playlist, setPlaylist] = useState<MediaItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [resumeAt, setResumeAt] = useState(0);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [drag, setDrag] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const pendingResumeAt = useRef<number | null>(null);
  const appendMode = useRef(false);

  const activeMedia = playlist[currentIndex] ?? null;

  const refreshHistory = useCallback(() => {
    setHistory(getHistory());
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [activeMedia, refreshHistory]);

  const openMediaItems = useCallback((items: MediaItem[], startAt = 0, append = false) => {
    if (items.length === 0) return;
    if (append) {
      setPlaylist((cur) => {
        if (cur.length === 0) {
          setCurrentIndex(0);
          setResumeAt(startAt);
          return items;
        }
        return [...cur, ...items];
      });
    } else {
      setPlaylist(items);
      setCurrentIndex(0);
      setResumeAt(startAt);
    }
    setPage("home");
  }, []);

  // Listen for OS file-association opens in Electron
  useEffect(() => {
    if (!isElectron() || !window.electronAPI) return;
    const off = window.electronAPI.onOpenVideo((p) => {
      pendingResumeAt.current = null;
      openMediaItems([payloadToMediaItem(p)], 0, false);
    });
    window.electronAPI.getPendingFile().then((p) => {
      if (p) {
        pendingResumeAt.current = null;
        openMediaItems([payloadToMediaItem(p)], 0, false);
      }
    });
    return off;
  }, [openMediaItems]);

  // Open native multi-file dialog in Electron or <input> in browser
  const triggerOpenDialog = useCallback(
    async (append = false) => {
      if (isElectron() && window.electronAPI?.media.openDialog) {
        const payloads = await window.electronAPI.media.openDialog();
        if (payloads.length > 0) {
          const start = append ? 0 : (pendingResumeAt.current ?? 0);
          pendingResumeAt.current = null;
          openMediaItems(payloads.map(payloadToMediaItem), start, append);
        }
        return;
      }
      appendMode.current = append;
      inputRef.current?.click();
    },
    [openMediaItems],
  );

  function handleFileList(list: FileList | null) {
    if (!list || list.length === 0) return;
    const videos = Array.from(list).filter(
      (f) => f.type.startsWith("video") || VIDEO_EXT_RE.test(f.name),
    );
    if (videos.length === 0) return;
    const append = appendMode.current;
    appendMode.current = false;
    const start = append ? 0 : (pendingResumeAt.current ?? 0);
    pendingResumeAt.current = null;
    openMediaItems(
      videos.map((f) => fileToMediaItem(f as LocalVideoFile)),
      start,
      append,
    );
  }

  const handleResumeHistory = useCallback(
    async (item: HistoryItem) => {
      const resumeTime =
        item.duration && item.progress && item.progress < 0.98
          ? Math.min(item.duration * item.progress, Math.max(0, item.duration - 0.5))
          : 0;

      // 1. Desktop zero-copy instant resume from disk path
      if (isElectron() && item.filePath && window.electronAPI?.media.openPath) {
        const payload = await window.electronAPI.media.openPath(item.filePath);
        if (payload) {
          openMediaItems([payloadToMediaItem(payload)], resumeTime, false);
          return;
        }
      }

      // 2. Browser IndexedDB replay
      const cached = await getVideo(item.id);
      if (cached) {
        openMediaItems([fileToMediaItem(cached as LocalVideoFile)], resumeTime, false);
        return;
      }

      // 3. Fallback: ask user to pick the file again and jump straight to saved timestamp
      pendingResumeAt.current = resumeTime;
      void triggerOpenDialog(false);
    },
    [openMediaItems, triggerOpenDialog],
  );

  const filteredHistory = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return history.filter((item) => {
      if (q && !item.name.toLowerCase().includes(q)) return false;
      const pct = item.progress ?? 0;
      if (libraryFilter === "in-progress") return pct > 0.01 && pct < 0.95;
      if (libraryFilter === "completed") return pct >= 0.95;
      return true;
    });
  }, [history, searchQuery, libraryFilter]);

  const librarySection = (
    <section aria-label="Recently played">
      <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 text-primary" />
          <h2 className="text-sm font-semibold tracking-wide uppercase text-muted-foreground">
            Recently played
          </h2>
          {history.length > 0 && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/10 text-muted-foreground tabular-nums">
              {history.length}
            </span>
          )}
        </div>
        {history.length > 0 && (
          <button
            onClick={async () => {
              await clearVideos();
              clearHistory();
              setHistory([]);
            }}
            className="text-xs text-muted-foreground hover:text-destructive transition"
          >
            Clear all
          </button>
        )}
      </div>

      {page === "library" && history.length > 0 && (
        <div className="flex flex-col sm:flex-row gap-2.5 mb-4">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search videos…"
              className="w-full glass rounded-xl pl-9 pr-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
            />
          </div>
          <div className="flex items-center gap-1 glass rounded-xl p-1">
            {(
              [
                ["all", "All"],
                ["in-progress", "In progress"],
                ["completed", "Completed"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                onClick={() => setLibraryFilter(val)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                  libraryFilter === val
                    ? "bg-primary/20 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {history.length === 0 ? (
        <div className="glass rounded-2xl p-8 text-center text-sm text-muted-foreground">
          Your watch history will appear here.
        </div>
      ) : filteredHistory.length === 0 ? (
        <div className="glass rounded-2xl p-8 text-center text-sm text-muted-foreground">
          No videos match your filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {(page === "home" ? filteredHistory.slice(0, 6) : filteredHistory).map((h) => (
            <HistoryCard
              key={h.id}
              item={h}
              onPick={() => void handleResumeHistory(h)}
              onRemove={async () => {
                await deleteVideo(h.id);
                removeHistory(h.id);
                refreshHistory();
              }}
            />
          ))}
        </div>
      )}

      {page === "home" && history.length > 6 && (
        <button
          onClick={() => setPage("library")}
          className="mt-3 w-full py-2 text-xs text-primary hover:underline"
        >
          View all {history.length} videos in Library →
        </button>
      )}
      {history.length > 0 && page === "library" && (
        <p className="mt-3 text-[11px] text-muted-foreground text-center">
          Click any video to resume right where you left off.
        </p>
      )}
    </section>
  );

  return (
    <div className="aether-shell relative min-h-[100dvh] z-10">
      <aside className="aether-sidebar" aria-label="Main menu">
        <button
          className="aether-brand"
          onClick={() => setPage("home")}
          aria-label="AetherPlay home"
        >
          <span className="glass rounded-xl p-2 glow-primary">
            <FilmIcon className="w-5 h-5 text-primary" />
          </span>
          <span>AetherPlay</span>
        </button>
        <nav className="aether-nav">
          <button
            aria-current={page === "home" ? "page" : undefined}
            onClick={() => setPage("home")}
          >
            <HomeIcon />
            <span>Home</span>
          </button>
          <button
            aria-current={page === "library" ? "page" : undefined}
            onClick={() => setPage("library")}
          >
            <Library />
            <span>Library</span>
          </button>
        </nav>
        <button className="aether-upload" onClick={() => void triggerOpenDialog(false)}>
          <Upload />
          <span>Open video</span>
        </button>
      </aside>

      <div className="aether-main">
        <header className="aether-header">
          <div className="aether-mobile-brand">
            <FilmIcon className="w-5 h-5 text-primary" />
            <span>AetherPlay</span>
          </div>
          <div className="aether-header-title">
            <h1>
              {page === "library"
                ? "Library"
                : activeMedia
                  ? "Now playing"
                  : "Your space"}
            </h1>
            <p>
              {page === "library"
                ? "Pick up where you left off"
                : activeMedia
                  ? activeMedia.name
                  : "Fast, private local video playback"}
            </p>
          </div>
          <div className="hidden sm:flex items-center gap-1.5 text-xs text-muted-foreground glass rounded-full px-3 py-1.5">
            <Sparkles className="w-3.5 h-3.5 text-primary" />
            Local playback · Zero tracking
          </div>
        </header>

        <nav className="aether-mobile-nav" aria-label="Main menu">
          <button
            aria-current={page === "home" ? "page" : undefined}
            onClick={() => setPage("home")}
          >
            <HomeIcon />
            <span>Home</span>
          </button>
          <button
            aria-current={page === "library" ? "page" : undefined}
            onClick={() => setPage("library")}
          >
            <Library />
            <span>Library</span>
          </button>
          <button onClick={() => void triggerOpenDialog(false)}>
            <Upload />
            <span>Open video</span>
          </button>
        </nav>

        <main className="aether-content">
          {activeMedia && (
            <section className="aether-player-section" aria-label="Video player">
              <GlassPlayer
                media={activeMedia}
                startAt={resumeAt}
                playlist={playlist}
                currentIndex={currentIndex}
                onSelectIndex={(idx) => {
                  setCurrentIndex(idx);
                  setResumeAt(0);
                }}
                onRemoveFromPlaylist={(idx) => {
                  setPlaylist((cur) => {
                    const next = cur.filter((_, i) => i !== idx);
                    if (next.length === 0) return [];
                    if (idx < currentIndex) setCurrentIndex((c) => Math.max(0, c - 1));
                    else if (idx === currentIndex) setCurrentIndex((c) => Math.min(c, next.length - 1));
                    return next;
                  });
                }}
                onAddVideos={() => void triggerOpenDialog(true)}
                onClose={() => {
                  setPlaylist([]);
                  setCurrentIndex(0);
                  refreshHistory();
                }}
                embedded
              />
            </section>
          )}

          {page === "home" && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
              <section
                onDragOver={(e) => {
                  e.preventDefault();
                  setDrag(true);
                }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDrag(false);
                  handleFileList(e.dataTransfer.files);
                }}
                className={`glass rounded-3xl p-10 sm:p-14 text-center transition-all h-full ${
                  drag ? "scale-[1.01] glow-primary border-primary" : ""
                }`}
              >
                <div className="mx-auto w-16 h-16 rounded-2xl glass-strong flex items-center justify-center mb-5">
                  <FolderOpen className="w-7 h-7 text-primary" />
                </div>
                <h3 className="text-xl font-semibold">Drop videos here</h3>
                <p className="text-sm text-muted-foreground mt-1">
                  MP4, MKV, WebM, MOV, AVI — drop one file or a whole playlist.
                </p>
                <button
                  onClick={() => void triggerOpenDialog(false)}
                  className="mt-6 inline-flex items-center gap-2 rounded-full px-5 py-2.5 bg-primary text-primary-foreground font-medium hover:brightness-110 transition glow-primary active:scale-95"
                >
                  <Play className="w-4 h-4 fill-current" />
                  Choose video
                </button>
              </section>
              {librarySection}
            </div>
          )}

          {page === "library" && <div className="aether-library-page">{librarySection}</div>}

          <input
            ref={inputRef}
            type="file"
            accept={VIDEO_TYPES}
            multiple
            className="hidden"
            onChange={(e) => {
              handleFileList(e.target.files);
              e.target.value = "";
            }}
          />
        </main>
      </div>
    </div>
  );
}

function HistoryCard({
  item,
  onPick,
  onRemove,
}: {
  item: HistoryItem;
  onPick: () => void;
  onRemove: () => void;
}) {
  const pct = Math.round((item.progress ?? 0) * 100);
  const dur = formatDuration(item.duration);
  return (
    <div className="glass rounded-2xl p-3.5 group relative hover:bg-[oklch(1_0_0_/_10%)] transition">
      <button onClick={onPick} className="w-full text-left pr-7">
        <div className="flex items-center gap-3.5">
          {item.thumbnail ? (
            <div className="w-20 h-12 rounded-xl overflow-hidden bg-black/50 shrink-0 relative border border-white/10">
              <img
                src={item.thumbnail}
                alt=""
                className="w-full h-full object-cover"
                loading="lazy"
              />
              {dur && (
                <span className="absolute bottom-1 right-1 px-1 py-0.5 rounded bg-black/75 text-[9px] font-mono tabular-nums">
                  {dur}
                </span>
              )}
            </div>
          ) : (
            <div className="w-12 h-12 rounded-xl glass-strong flex items-center justify-center shrink-0">
              <FilmIcon className="w-5 h-5 text-primary" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="font-medium text-sm truncate">{item.name}</div>
            <div className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
              {formatSize(item.size)}
              {dur && !item.thumbnail ? ` · ${dur}` : ""} · {pct}% watched
            </div>
            <div className="mt-2 h-1 rounded-full bg-white/10 overflow-hidden">
              <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
          </div>
        </div>
      </button>
      <button
        onClick={onRemove}
        aria-label="Remove from history"
        className="absolute top-2.5 right-2.5 p-1.5 rounded-lg opacity-0 group-hover:opacity-100 hover:bg-destructive/30 hover:text-destructive transition"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
