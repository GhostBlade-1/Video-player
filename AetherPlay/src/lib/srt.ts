// Convert SRT subtitle text to WebVTT (tolerant of messy real-world files)
// and support live timestamp shifting for subtitle sync adjustment.

export function srtToVtt(srt: string): string {
  const body = srt
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    // 1-2 digit hours, comma or dot, 1-3 digit millis -> HH:MM:SS.mmm
    .replace(
      /(^|\n)\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})[^\n]*/g,
      (_m, lead, h1, m1, s1, ms1, h2, m2, s2, ms2) =>
        `${lead}${h1.padStart(2, "0")}:${m1}:${s1}.${ms1.padEnd(3, "0")} --> ${h2.padStart(2, "0")}:${m2}:${s2}.${ms2.padEnd(3, "0")}`,
    )
    // Drop SSA/ASS-style override tags like {\an8}, which WebVTT can't parse
    .replace(/\{\\[^}]*\}/g, "");
  return "WEBVTT\n\n" + body.trim() + "\n";
}

// Decode subtitle bytes: UTF-8 first, then UTF-16 (BOM), then Windows-1252
// so non-UTF-8 subtitle files don't show up as garbled or empty.
export function decodeSubtitleBytes(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function bufferToVttText(buffer: ArrayBuffer): string {
  const text = decodeSubtitleBytes(buffer);
  const isVtt = /^\s*(\uFEFF)?WEBVTT/i.test(text);
  return isVtt ? text.replace(/^\s*\uFEFF?/, "") : srtToVtt(text);
}

export async function fileToVttText(file: File): Promise<string> {
  return bufferToVttText(await file.arrayBuffer());
}

export async function fileToVttUrl(file: File): Promise<string> {
  const vtt = await fileToVttText(file);
  return vttTextToUrl(vtt);
}

export function vttTextToUrl(vtt: string): string {
  const blob = new Blob([vtt], { type: "text/vtt" });
  return URL.createObjectURL(blob);
}

function parseVttTime(h: string | undefined, m: string, s: string, ms: string): number {
  const hours = h ? parseInt(h, 10) : 0;
  return hours * 3600 + parseInt(m, 10) * 60 + parseInt(s, 10) + parseInt(ms.padEnd(3, "0"), 10) / 1000;
}

function formatVttTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Shift all WebVTT cue timestamps by `offsetSeconds` (positive = later, negative = earlier). */
export function shiftVttTimestamps(vtt: string, offsetSeconds: number): string {
  if (!offsetSeconds) return vtt;
  return vtt.replace(
    /(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{1,3})/g,
    (_match, h1, m1, s1, ms1, h2, m2, s2, ms2) => {
      const start = parseVttTime(h1, m1, s1, ms1) + offsetSeconds;
      const end = parseVttTime(h2, m2, s2, ms2) + offsetSeconds;
      const safeStart = Math.max(0, start);
      const safeEnd = Math.max(safeStart + 0.05, end);
      return `${formatVttTime(safeStart)} --> ${formatVttTime(safeEnd)}`;
    },
  );
}
