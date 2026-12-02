import { toPlayQualityLevel } from "@/src/lib/play-quality";
import type { OfflineAudioSource } from "@/src/types/music";

const MAX_BYTES = 256 * 1024 * 1024;
const formats = new Map([
  ["mp3", "audio/mpeg"], ["flac", "audio/flac"], ["m4a", "audio/mp4"], ["mp4", "audio/mp4"],
  ["aac", "audio/aac"], ["ogg", "audio/ogg"], ["wav", "audio/wav"]
]);

export function requestsOfflineAudio(value: string | null) {
  return value === "v1" || value === "android" || value === "harmonyos" || value === "windows";
}

export function officialAudioHttpsUrl(value?: string | null): string | undefined {
  if (!value) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password || url.hash ||
      !url.hostname.endsWith(".music.126.net")) return;
  url.protocol = "https:";
  return url.href;
}

export function offlineAudioSource(trackId: string, source: {
  id?: string;
  url?: string | null;
  md5?: string;
  level?: string;
  format?: string;
  bytes?: number;
  durationMs?: number;
}): OfflineAudioSource | undefined {
  const md5 = source.md5?.toLowerCase();
  const level = toPlayQualityLevel(source.level);
  const bytes = source.bytes ?? 0;
  const durationMs = source.durationMs ?? 0;
  const mime = formats.get(source.format?.toLowerCase() ?? "");
  if (source.id !== trackId || !source.url || !md5 || !/^[a-f0-9]{32}$/.test(md5) || !mime || !level ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES ||
      !Number.isSafeInteger(durationMs) || durationMs <= 0) return;

  const url = officialAudioHttpsUrl(source.url);
  if (url) return { url, mime, bytes, level, md5, durationMs };
}
