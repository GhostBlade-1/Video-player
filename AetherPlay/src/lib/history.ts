export type HistoryItem = {
  id: string;
  name: string;
  size: number;
  duration?: number;
  lastPlayed: number;
  progress?: number; // 0..1
  /** Local disk path on desktop for instant zero-copy resume. */
  filePath?: string;
  /** Small JPEG preview thumbnail captured during playback. */
  thumbnail?: string;
};

const KEY = "lumen.history.v1";
const MAX = 32;

function read(): HistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function write(items: HistoryItem[]) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(KEY, JSON.stringify(items.slice(0, MAX)));
  } catch {
    // If localStorage is near quota (e.g., thumbnails), strip oldest thumbnails and retry
    try {
      const trimmed = items.slice(0, MAX).map((item, idx) =>
        idx > 8 ? { ...item, thumbnail: undefined } : item,
      );
      localStorage.setItem(KEY, JSON.stringify(trimmed));
    } catch {
      /* storage unavailable */
    }
  }
}

export function getHistory(): HistoryItem[] {
  return read().sort((a, b) => b.lastPlayed - a.lastPlayed);
}

export function makeId(name: string, size: number) {
  return `${name}::${size}`;
}

export function upsertHistory(item: HistoryItem) {
  const items = read();
  const i = items.findIndex((x) => x.id === item.id);
  if (i >= 0) {
    items[i] = {
      ...items[i],
      ...item,
      // Preserve existing thumbnail / filePath if not provided in this update
      thumbnail: item.thumbnail ?? items[i].thumbnail,
      filePath: item.filePath ?? items[i].filePath,
    };
  } else {
    items.unshift(item);
  }
  write(items);
}

export function removeHistory(id: string) {
  write(read().filter((x) => x.id !== id));
}

export function clearHistory() {
  write([]);
}
