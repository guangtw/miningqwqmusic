import { createHash, randomBytes } from "node:crypto";
import { open, unlink, statfs, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once, EventEmitter } from "node:events";
import { AppError } from "@/src/lib/errors";
import { retryAfterMs } from "@/src/lib/http";
import { accountServiceUrl } from "@/src/lib/account-service";
import type { PlaySource, PlayUnblockMode } from "@/src/types/music";
import { officialAudioHttpsUrl } from "./offline-audio";
import { miningSessionCookie, miningSessionOwner, recentSessionSource } from "./session-play-source";
import { runMusicRequest } from "./request-context";
import { getPlaySource } from "./service";
import { renderStream, streamGeometry, seekableWave, waveHeader } from "./mining-stream";
import { MiningPlaybackDemand, MiningScheduler, renderPriority } from "./mining-scheduler";

const MAX_BYTES = 1200 * 1024 ** 2;
const MAX_AGE = 20 * 60_000;
const unavailable = () => Error("Mining stream unavailable");

// Additional providers used by the ordinary resolver. Never accept a media URL from the listener.
function mediaAddress(value: string) {
  const official = officialAudioHttpsUrl(value);
  if (official) return official;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  const providers = [".kuwo.cn", ".kugou.com", ".kgimg.com", ".music.tc.qq.com", ".qqmusic.qq.com"];
  if (!["http:", "https:"].includes(url.protocol) || url.port || url.hash || url.username || url.password ||
      !providers.some(domain => url.hostname.endsWith(domain))) return;
  url.protocol = "https:";
  return url.href;
}

async function fetchService(url: string | URL, init: RequestInit) {
  const response = await fetch(url, init);
  if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
  await response.body?.cancel();
  const delayMs = retryAfterMs(response.headers.get("retry-after")) ?? (response.status === 429 ? 5000 : 1000);
  throw new AppError("Mining service temporarily unavailable", {
    code: 3107, status: 503, retryable: true, retryAfterSeconds: Math.max(1, Math.ceil(delayMs / 1000))
  });
}

async function fetchRecording(initial: string, signal: AbortSignal) {
  let address = initial;
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetchService(address, { redirect: "manual", cache: "no-store", signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    const next = location && mediaAddress(new URL(location, address).href);
    if (!next) throw unavailable();
    address = next;
  }
  throw unavailable();
}

async function session(request: Request) {
  const cookie = miningSessionCookie(request);
  if (!cookie) throw unavailable();
  const response = await fetchService(accountServiceUrl(["auth", "session"]), {
    headers: { cookie }, redirect: "error", cache: "no-store",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
  });
  if (!response.ok) { await response.body?.cancel(); throw unavailable(); }
  const body = await response.json();
  const grant = body?.data?.playbackAuthorization;
  const until = grant?.expiresAt == null ? Infinity : Date.parse(grant.expiresAt);
  if (body?.code !== 0 || grant?.enabled !== true || grant.status !== "active" || !(until > Date.now())) throw unavailable();
  return { owner: miningSessionOwner(cookie), version: grant.version as number, until };
}

type Ticket = { owner: string; player: string; version: number; until: number; key: string; id: string; mode: PlayUnblockMode; demand: MiningPlaybackDemand;
  recording?: Pick<PlaySource, "resolvedVia" | "catalogFileMatch">;
  cacheApproved?: boolean; cacheRequestedUntil?: number; retired?: boolean; nativeWave: boolean; controller: AbortController; job?: Job; prepared: Promise<Job>; waiters: number };
class Job {
  readonly controller = new AbortController();
  readonly events = new EventEmitter().setMaxListeners(64);
  readonly created = Date.now();
  readonly tickets = new Set<Ticket>();
  file?: FileHandle;
  written = 0;
  waveFile?: FileHandle;
  waveWritten = 0;
  pcmBytes = 0;
  reserved = 0;
  readers = 0;
  lastUsed = Date.now();
  firstRead = 0;
  // A native player can close its Range request and play the buffered data for minutes.
  bufferedUntil = 0;
  waveReaders = 0;
  audioStart = Infinity;
  done = false;
  inputMd5 = "";
  outputMd5 = "";
  cacheKey = "";
  cacheUntil = 0;
  constructor(readonly identity: string, readonly frames: number, readonly track: string) {}
}
type Pool = { jobs: Map<string, Job>; tickets: Map<string, Ticket>; scheduler: MiningScheduler };
const shared = globalThis as typeof globalThis & { __miningStreams?: Pool };
const pool: Pool = shared.__miningStreams ??= { jobs: new Map(), tickets: new Map(), scheduler: new MiningScheduler(3) };

function drop(ticket: Ticket) {
  pool.tickets.delete(ticket.key);
  ticket.controller.abort();
  const job = ticket.job;
  if (!job) return;
  job.tickets.delete(ticket);
  if (!job.tickets.size && job.cacheUntil <= Date.now()) dispose(job);
}
function retire(ticket: Ticket) {
  if (ticket.cacheRequestedUntil && ticket.cacheRequestedUntil > Date.now()) {
    // A confirmed audible version may still be filling the listener's cache after a track change.
    ticket.retired = true;
    ticket.until = Math.min(ticket.until, ticket.cacheRequestedUntil);
  } else drop(ticket);
}
function dispose(job: Job, reason?: unknown) {
  if (job.controller.signal.aborted) return;
  job.controller.abort(reason);
  pool.jobs.delete(job.identity);
  for (const ticket of job.tickets) { pool.tickets.delete(ticket.key); ticket.controller.abort(); }
  job.tickets.clear();
  job.events.emit("progress");
  void job.waveFile?.close().catch(() => {});
  void job.file?.close().catch(() => {});
}
async function reserve(job: Job, bytes: number) {
  const disk = await statfs(tmpdir());
  job.controller.signal.throwIfAborted();
  const used = [...pool.jobs.values()].reduce((sum, item) => sum + item.reserved, 0);
  if (used + bytes > MAX_BYTES || disk.bavail * disk.bsize < MAX_BYTES + 512 * 1024 ** 2) throw unavailable();
  job.reserved += bytes;
  let file: FileHandle | undefined;
  try {
    const name = path.join(tmpdir(), "mining-stream-" + randomBytes(24).toString("hex"));
    file = await open(name, "wx+", 0o600);
    await unlink(name);
    job.controller.signal.throwIfAborted();
    return file;
  } catch (error) {
    job.reserved -= bytes;
    await file?.close();
    throw error;
  }
}
async function render(job: Job, url: string, maxBytes: number, nativeWave: boolean) {
  const { signal } = job.controller;
  job.file = await reserve(job, maxBytes);
  const waveSize = 44 + job.frames * 6;
  if (nativeWave) {
    // A finite native stream shares the exact samples passed to the FLAC encoder.
    // If there is only space for FLAC, the existing lossless range decoder can still serve it.
    job.waveFile = await reserve(job, waveSize).catch(() => undefined);
    if (job.waveFile) {
      await job.waveFile.writeFile(waveHeader(job.frames));
      job.waveWritten = 44;
    }
  }
  const response = await fetchRecording(url, signal);
  let prefix: Buffer = Buffer.alloc(0);
  const outputDigest = createHash("md5");
  job.inputMd5 = await renderStream(response, job.frames, signal, async bytes => {
    outputDigest.update(bytes);
    signal.throwIfAborted();
    if (job.written + bytes.length > maxBytes) throw unavailable();
    await job.file!.writeFile(bytes);
    job.written += bytes.length;
    if (!Number.isFinite(job.audioStart)) {
      prefix = Buffer.concat([prefix, bytes]);
      let pos = 4;
      while (pos + 4 <= prefix.length) {
        const last = !!(prefix[pos] & 128);
        pos += 4 + prefix.readUIntBE(pos + 1, 3);
        if (last) { job.audioStart = pos; prefix = Buffer.alloc(0); break; }
      }
      if (prefix.length > 256 * 1024) throw unavailable();
    }
    job.events.emit("progress");
  }, async rendered => {
    const lead = () => {
      let cursor = 0;
      const now = Date.now();
      for (const listener of job.tickets) {
        if (!listener.retired && listener.demand.startedAt) cursor = Math.max(cursor, (now - listener.demand.startedAt) / 1000);
      }
      return renderPriority(rendered, cursor);
    };
    return pool.scheduler.acquire(lead, signal);
  }, async bytes => {
    if (job.waveFile) {
      if (job.waveWritten + bytes.length > waveSize) throw unavailable();
      await job.waveFile.writeFile(bytes);
      job.waveWritten += bytes.length;
    }
    job.pcmBytes += bytes.length;
    job.events.emit("progress");
  });
  if (job.written <= job.audioStart || job.pcmBytes !== job.frames * 6) throw unavailable();
  job.outputMd5 = outputDigest.digest("hex");
  job.done = true;
  job.reserved = job.written + job.waveWritten;
  job.events.emit("progress");
}
async function resolveRecording(ticket: Ticket) {
  const signal = ticket.controller.signal;
  const request = new Request("https://mining.invalid/play-url", { signal });
  const source = await runMusicRequest(request, async () => {
    const recent = recentSessionSource(ticket.owner, ticket.id, ticket.version, ticket.mode);
    if (recent && mediaAddress(recent.url)) return recent;
    const selected = await getPlaySource(ticket.id, { level: "hires", unblockMode: ticket.mode });
    if (mediaAddress(selected.url) || ticket.mode === "force_off") return selected;
    return getPlaySource(ticket.id, { level: "hires", unblockMode: "force_off" });
  }, ticket.owner.slice(0, 16));
  signal.throwIfAborted();
  const url = mediaAddress(source.url);
  if (!url || source.trackId !== ticket.id || source.preview !== false || source.restrictionReason ||
      !["primary", "unblock"].includes(source.resolvedVia ?? "") || !["free", "vip"].includes(source.access ?? "") ||
      !source.durationMs) throw unavailable();
  ticket.recording = { resolvedVia: source.resolvedVia, catalogFileMatch: source.catalogFileMatch };
  const { frames, maxBytes } = streamGeometry(source.durationMs);
  ticket.until = Math.min(ticket.until, source.expiresAt ? Date.parse(source.expiresAt) : Infinity,
    Date.now() + (source.ttlSeconds ?? MAX_AGE / 1000) * 1000);
  if (!(ticket.until > Date.now())) throw unavailable();
  // Each listener resolved this exact HTTPS rendition independently under their own grant.
  const identity = createHash("sha256").update(JSON.stringify([ticket.id, url, frames])).digest("hex");
  let job = pool.jobs.get(identity);
  if (!job) {
    if (pool.jobs.size >= 15) throw unavailable();
    job = new Job(identity, frames, ticket.id);
    pool.jobs.set(identity, job);
    const worker = job;
    const timer = setInterval(() => {
      const now = Date.now();
      for (const t of worker.tickets) if (t.until <= now) drop(t);
      if (now - worker.created > MAX_AGE || (!worker.done && now - worker.created > worker.frames / 48 + 120_000) ||
          (worker.cacheUntil <= now && worker.bufferedUntil <= now && !worker.readers && ![...worker.tickets].some(t => t.waiters) && now - worker.lastUsed > 60_000)) dispose(worker);
    }, 1000);
    timer.unref();
    worker.controller.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    void render(job, url, maxBytes, ticket.nativeWave).catch(error => dispose(worker, error));
  }
  ticket.job = job;
  job.tickets.add(ticket);
  return job;
}

export async function prepareSessionMining(request: Request, id: string, mode: PlayUnblockMode) {
  if (!/^[1-9]\d{0,19}$/.test(id)) throw unavailable();
  const grant = await session(request);
  const player = request.headers.get("x-mining-player") ?? "default";
  if (!/^(default|[a-f0-9-]{36})$/.test(player)) throw unavailable();
  const owned = [...pool.tickets.values()].filter(t => !t.retired && t.owner === grant.owner && t.player === player);
  let ticket = owned.find(t => t.id === id && t.mode === mode && t.version === grant.version && t.until > Date.now());
  if (!ticket) {
    for (const previous of owned) retire(previous);
    if (pool.tickets.size >= 32) throw unavailable();
    const current: Ticket = { ...grant, id, mode, player, nativeWave: request.headers.get("x-mining-transport") === "wave", until: Math.min(grant.until, Date.now() + MAX_AGE),
      key: randomBytes(32).toString("hex"), waiters: 0, controller: new AbortController(), demand: new MiningPlaybackDemand(),
      prepared: Promise.resolve().then(() => resolveRecording(current)) };
    pool.tickets.set(current.key, current);
    ticket = current;
  }
  const current = ticket;
  current.waiters++;
  const signal = AbortSignal.any([request.signal, current.controller.signal, AbortSignal.timeout(40_000)]);
  const stop = () => { if (current.waiters === 1 && !current.job?.firstRead) drop(current); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const job = await current.prepared;
    signal.throwIfAborted();
    while (job.written <= job.audioStart) await once(job.events, "progress", { signal });
    job.lastUsed = Date.now();
    return { trackId: id, eq: true, audience: "playback-authorized", preview: false, frames: job.frames,
      sampleRate: 48000, durationMs: job.frames / 48, growing: !job.done, seekPreparation: true, renderVersion: "mining-session-flac-v1",
      ...current.recording,
      expiresAt: new Date(current.until).toISOString(), url: "/api/music/track/" + id + "/mining/session-" + current.key + ".flac" };
  } catch (error) {
    const cause = current.job?.controller.signal.reason ?? error;
    if (!current.job || current.waiters === 1 && !current.job.firstRead) drop(current);
    throw cause;
  } finally {
    current.waiters--;
    signal.removeEventListener("abort", stop);
  }
}

export async function openSessionMining(request: Request, id: string, key: string, wave = false) {
  const ticket = pool.tickets.get(key);
  if (!ticket?.job || ticket.retired || ticket.id !== id) throw unavailable();
  const grant = await session(request);
  const job = ticket.job;
  if (ticket.owner !== grant.owner || ticket.version !== grant.version || ticket.until <= Date.now() ||
      ticket.controller.signal.aborted || job.readers >= 32 || wave && job.waveReaders >= 6) throw unavailable();
  const reader = new AbortController();
  const signal = AbortSignal.any([request.signal, reader.signal, ticket.controller.signal]);
  job.readers++;
  job.lastUsed = Date.now();
  job.firstRead ||= job.lastUsed;
  async function readFlac(buffer: Buffer, offset: number, length: number, position: number, active = signal) {
    active.throwIfAborted();
    while (!job.done && job.written <= position) await once(job.events, "progress", { signal: active });
    job.lastUsed = Date.now();
    if (position >= job.written) return { bytesRead: 0 };
    return job.file!.read(buffer, offset, Math.min(job.written - position, length), position);
  }
  async function* encoded(active: AbortSignal) {
    let at = 0;
    while (true) {
      const block = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await readFlac(block, 0, block.length, at, active);
      if (!bytesRead) return;
      yield block.subarray(0, bytesRead);
      at += bytesRead;
    }
  }
  const pcm = wave && !job.waveFile ? seekableWave(job.frames, signal, encoded) : undefined;
  const spool = wave ? job.waveFile : undefined;
  async function readWave(buffer: Buffer, offset: number, length: number, position: number) {
    signal.throwIfAborted();
    while (!job.done && job.waveWritten <= position) await once(job.events, "progress", { signal });
    job.lastUsed = Date.now();
    return spool!.read(buffer, offset, Math.min(length, Math.max(0, job.waveWritten - position)), position);
  }
  if (wave) job.waveReaders++;
  const mediaFile = spool ? { read: readWave } : pcm?.file ?? { read: readFlac };
  let deliveredEnd = 0;
  return { size: spool ? 44 + job.frames * 6 : pcm?.size ?? (job.done ? job.written : undefined),
    async prepareSeek(frame: number) {
      if (!Number.isSafeInteger(frame) || frame < 1 || frame > job.frames) throw unavailable();
      ticket.demand.openRange(44 + frame * 6, Date.now());
      const timeout = AbortSignal.timeout(5000);
      const wait = AbortSignal.any([signal, timeout]);
      try {
        while (!job.done && job.pcmBytes < frame * 6) await once(job.events, "progress", { signal: wait });
      } catch (error) {
        signal.throwIfAborted();
        if (!timeout.aborted) throw error;
      }
      return Math.min(job.frames, Math.floor(job.pcmBytes / 6));
    },
    async complete() {
      while (!job.done) await once(job.events, "progress", { signal });
      return job.written;
    },
    deadline: () => Math.min(grant.until, ticket.until), retentionSignal: ticket.controller.signal,
    file: {
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        if (!deliveredEnd) {
          ticket.demand.startedAt ||= Date.now();
          if (wave && length > 1024) ticket.demand.openRange(position, Date.now());
        }
        const result = await mediaFile.read(buffer, offset, length, position);
        if (result.bytesRead) {
          deliveredEnd = Math.max(deliveredEnd, position + result.bytesRead);
          if (wave) ticket.demand.waveEnd = Math.max(ticket.demand.waveEnd, deliveredEnd);
        }
        return result;
      }
    },
    async release() {
      job.readers--; job.lastUsed = Date.now(); reader.abort();
      if (deliveredEnd > 1024) {
        // FLAC has variable-sized frames. Its duration bounds the buffered audio;
        // PCM has exactly 288 bytes per millisecond. HEAD and header probes stay idle.
        const ms = wave ? Math.max(0, deliveredEnd - 44) / 288 : job.frames / 48;
        job.bufferedUntil = Math.max(job.bufferedUntil, Math.min(ticket.until, job.lastUsed + ms + 15000));
      }
      if (wave) job.waveReaders--;
      if (pcm) await pcm.close();
    } };
}

export async function releaseSessionMining(request: Request, id: string, key: string) {
  const ticket = pool.tickets.get(key);
  if (ticket?.id === id && (await session(request)).owner === ticket.owner) retire(ticket);
}

// Only the exact input bytes approved by the ordinary offline resolver may be saved.
// The media capability expires quickly and conveys no account or general streaming credential.
export async function miningCacheManifest(request: Request, id: string, key: string) {
  const ticket = pool.tickets.get(key);
  const grant = await session(request);
  if (!ticket?.job || ticket.id !== id || ticket.owner !== grant.owner || ticket.version !== grant.version ||
      ticket.until <= Date.now()) throw unavailable();
  const job = ticket.job;
  const signal = AbortSignal.any([request.signal, ticket.controller.signal, job.controller.signal, AbortSignal.timeout(120000)]);
  ticket.cacheRequestedUntil ??= Math.min(ticket.until, Date.now() + 120000);
  if (!ticket.cacheApproved) {
    const source = await runMusicRequest(new Request(request.url, { signal }), () =>
      getPlaySource(id, { level: "hires", unblockMode: ticket.mode, forOffline: true }), ticket.owner.slice(0, 16));
    const offline = source.offline;
    if (source.trackId !== id || source.access !== "free" || source.preview !== false || source.restrictionReason ||
        !offline || !officialAudioHttpsUrl(offline.url)) throw unavailable();
    while (!job.done) await once(job.events, "progress", { signal });
    if (job.inputMd5 !== offline.md5 || job.written > 256 * 1024 ** 2) throw unavailable();
    ticket.cacheApproved = true;
  }
  signal.throwIfAborted();
  if (ticket.until <= Date.now()) throw unavailable();
  job.cacheKey ||= randomBytes(32).toString("hex");
  job.cacheUntil = Math.min(Date.now() + 120000, ticket.until, grant.until);
  const url = "https://echo.miningqwq.cn/api/music/track/" + id + "/mining/cache-" + job.cacheKey + ".flac";
  return { trackId: id, preview: false, access: "free", rendition: "mining", sourceMd5: job.inputMd5, url, offline: {
    url, mime: "audio/flac", level: "hires", durationMs: Math.round(job.frames / 48), bytes: job.written, md5: job.outputMd5
  } };
}

export function openMiningCache(id: string, key: string) {
  const job = [...pool.jobs.values()].find(item => item.cacheKey === key && item.track === id);
  if (!job?.done || !job.file || job.cacheUntil <= Date.now() || job.readers >= 32) throw unavailable();
  job.readers++;
  job.lastUsed = Date.now();
  return { size: job.written, file: job.file, retentionSignal: job.controller.signal, deadline: () => job.cacheUntil,
    async release() { job.readers--; job.lastUsed = Date.now(); } };
}
