import { createHash } from "node:crypto";
import type { ApiPlaySource } from "./quality";
import type { PlayUnblockMode } from "@/src/types/music";

// Reuse the highest-quality source just resolved for this listening session.
export function miningSessionCookie(request: Request) {
  const tokens = request.headers.get("cookie")?.split(";").map(s => s.trim()).filter(s => /^mqm_refresh_token\s*=/.test(s));
  if (tokens?.length === 1 && /^mqm_refresh_token=[^;\s]+$/.test(tokens[0])) return tokens[0];
}
export function miningSessionOwner(cookie: string) {
  return createHash("sha256").update(cookie).digest("hex");
}
type Issued = { track: string; version: number; mode: PlayUnblockMode; source: ApiPlaySource; until: number };
const state = globalThis as typeof globalThis & { __miningIssuedSources?: Map<string, Issued> };
const issued = state.__miningIssuedSources ??= new Map();
export function moveSessionSource(previous: string, next: string) {
  const item = issued.get(previous);
  issued.delete(previous);
  if (item && item.until > Date.now()) issued.set(next, item);
}
export function rememberSessionSource(request: Request, track: string, version: number, mode: PlayUnblockMode, source: ApiPlaySource,
  lifetimeMs = 300000) {
  const cookie = miningSessionCookie(request);
  if (!cookie || source.trackId !== track || source.preview !== false || source.restrictionReason || !source.durationMs ||
    !["primary", "unblock"].includes(source.resolvedVia ?? "") || !["free", "vip"].includes(source.access ?? "")) return;
  const now = Date.now();
  const expires = Math.min(source.expiresAt ? Date.parse(source.expiresAt) : Infinity,
    now + 1000 * (source.ttlSeconds ?? 1200));
  const until = Math.min(now + lifetimeMs, expires - 15000);
  const owner = miningSessionOwner(cookie);
  for (const [key, item] of issued) if (item.until <= now || key === owner) issued.delete(key);
  if (issued.size >= 64) issued.delete(issued.keys().next().value!);
  if (until > now) issued.set(owner, { track, version, mode, source: { ...source, expiresAt: new Date(expires).toISOString() }, until });
}
export function recentSessionSource(owner: string, track: string, version: number, mode: PlayUnblockMode, consume = false) {
  const item = issued.get(owner);
  if (item?.track === track && item.version === version && item.mode === mode && item.until > Date.now()) {
    if (consume) issued.delete(owner);
    return item.source;
  }
}
