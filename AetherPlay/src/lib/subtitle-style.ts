// Subtitle appearance settings, saved between sessions.
export type SubtitleStyle = {
  fontSize: number; // px
  textColor: string; // hex
  bgColor: string; // hex
  bgOpacity: number; // 0..1
  bold: boolean;
  outline: boolean; // text shadow / outline
  offset: number; // vertical position: + raises, - lowers (px)
};

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  fontSize: 20,
  textColor: "#ffffff",
  bgColor: "#000000",
  bgOpacity: 0.82,
  bold: true,
  outline: true,
  offset: 0,
};

export const SUBTITLE_OFFSET_MIN = -120;
export const SUBTITLE_OFFSET_MAX = 200;

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

const KEY = "aetherplay.subtitleStyle";

export function loadSubtitleStyle(): SubtitleStyle {
  if (typeof window === "undefined") return DEFAULT_SUBTITLE_STYLE;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_SUBTITLE_STYLE;
    const saved = JSON.parse(raw) as Partial<SubtitleStyle>;
    const merged = { ...DEFAULT_SUBTITLE_STYLE, ...saved };
    merged.fontSize = clamp(Number(merged.fontSize) || 20, 12, 64);
    merged.bgOpacity = clamp(Number(merged.bgOpacity), 0, 1);
    if (Number.isNaN(merged.bgOpacity)) merged.bgOpacity = DEFAULT_SUBTITLE_STYLE.bgOpacity;
    merged.offset = clamp(Number(merged.offset) || 0, SUBTITLE_OFFSET_MIN, SUBTITLE_OFFSET_MAX);
    return merged;
  } catch {
    return DEFAULT_SUBTITLE_STYLE;
  }
}

export function saveSubtitleStyle(style: SubtitleStyle) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(KEY, JSON.stringify(style));
  } catch {
    /* storage unavailable */
  }
}

export function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return `rgba(0,0,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}
