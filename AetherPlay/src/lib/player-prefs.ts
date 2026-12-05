export type VideoFitMode = "contain" | "cover" | "fill" | "16:9" | "4:3" | "21:9";

export type PlayerPrefs = {
  /** 0..2 (0% to 200% with Web Audio gain boost above 100%) */
  volume: number;
  muted: boolean;
  rate: number;
  loop: boolean;
  autoAdvance: boolean;
  fitMode: VideoFitMode;
};

export const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  volume: 1,
  muted: false,
  rate: 1,
  loop: false,
  autoAdvance: true,
  fitMode: "contain",
};

const KEY = "aetherplay.playerPrefs.v1";

const VALID_FIT: ReadonlySet<string> = new Set(["contain", "cover", "fill", "16:9", "4:3", "21:9"]);

export function loadPlayerPrefs(): PlayerPrefs {
  if (typeof window === "undefined") return DEFAULT_PLAYER_PREFS;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_PLAYER_PREFS;
    const saved = JSON.parse(raw) as Partial<PlayerPrefs>;
    const volume = Number.isFinite(saved.volume)
      ? Math.min(2, Math.max(0, Number(saved.volume)))
      : DEFAULT_PLAYER_PREFS.volume;
    const rate = Number.isFinite(saved.rate)
      ? Math.min(3, Math.max(0.25, Number(saved.rate)))
      : DEFAULT_PLAYER_PREFS.rate;
    const fitMode =
      typeof saved.fitMode === "string" && VALID_FIT.has(saved.fitMode)
        ? (saved.fitMode as VideoFitMode)
        : DEFAULT_PLAYER_PREFS.fitMode;
    return {
      volume,
      muted: Boolean(saved.muted),
      rate,
      loop: Boolean(saved.loop),
      autoAdvance: saved.autoAdvance !== undefined ? Boolean(saved.autoAdvance) : true,
      fitMode,
    };
  } catch {
    return DEFAULT_PLAYER_PREFS;
  }
}

export function savePlayerPrefs(prefs: PlayerPrefs) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable */
  }
}
