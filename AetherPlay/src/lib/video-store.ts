// IndexedDB store for browser-mode video blobs so history items can replay
// without re-uploading. In Electron desktop mode, videos stream directly from
// their disk path via `aether-media://`, so IndexedDB caching is skipped.

const DB = "aetherplay";
const STORE = "videos";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const MAX_STORED_BYTES = 1024 * 1024 * 1024; // 1 GiB

export async function putVideo(id: string, file: File): Promise<void> {
  if (file.size > MAX_STORED_BYTES) return;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota && est.usage !== undefined && est.quota - est.usage < file.size * 1.2) return;
  } catch {
    /* estimate unavailable: just try */
  }
  try {
    await tx("readwrite", (s) => s.put({ blob: file, name: file.name, type: file.type }, id));
  } catch (e) {
    console.warn("video-store put failed", e);
  }
}

export async function getVideo(id: string): Promise<File | null> {
  try {
    const rec = await tx<{ blob: Blob; name: string; type?: string } | undefined>(
      "readonly",
      (s) => s.get(id),
    );
    if (!rec) return null;
    return new File([rec.blob], rec.name, { type: rec.type || "video/mp4" });
  } catch {
    return null;
  }
}

export async function deleteVideo(id: string): Promise<void> {
  try {
    await tx("readwrite", (s) => s.delete(id));
  } catch (error) {
    console.warn("video-store delete failed", error);
  }
}

export async function clearVideos(): Promise<void> {
  try {
    await tx("readwrite", (s) => s.clear());
  } catch (error) {
    console.warn("video-store clear failed", error);
  }
}
