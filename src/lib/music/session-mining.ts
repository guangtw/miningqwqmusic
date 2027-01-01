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
import { miningSessionCookie, miningSessionOwner, moveSessionSource, recentSessionSource, rememberSessionSource } from "./session-play-source";
import { runMusicRequest } from "./request-context";
import { getPlaySource } from "./service";
import { resumableRecording } from "./mining-transfer";
import { renderStream, renderSeekPcm, streamGeometry, seekableWave, waveHeader, seekHistoryFrames } from "./mining-stream";
import { MiningGains } from "./mining-gains";
import { MiningBuffer, MiningPlaybackDemand, MiningScheduler, renderPriority } from "./mining-scheduler";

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
    const response = await fetchService(address, { redirect: "manual", cache: "no-store", signal, headers: { "Accept-Encoding": "identity" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return resumableRecording(response, signal, (headers, active) =>
        fetchService(address, { redirect: "error", cache: "no-store", signal: active, headers }));
    }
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
  warmedNext?: boolean;
  cacheWriters?: number;
  seekWindow?: SeekWindow; cacheApproved?: boolean; cacheRequestedUntil?: number; retired?: boolean; controller: AbortController; job?: Job; prepared: Promise<Job>; waiters: number };
// Retain the decoded source only for this authorized job. Each seek reads the same
// resampled frames as normal playback, including codec delay and gapless trimming.
type SeekWindow = {
  first: number; last: number; prefetchUntil: number;
  file?: FileHandle; controller: AbortController; reserved: number; readers: number;
};
const RATE = 48000;
// Preserve existing seek boundaries. Both the v6 analysis hop (480 frames)
// and the previous EQ / contrast clocks (1056, 128, 256) divide PHASE.
const PHASE = 211200;
// Keep nearby seeks on the existing stream. Shorter worker history must
// not create extra renderers for jumps the main decoder can cover.
const SEEK_DISTANCE = 24 * RATE;

class Job {
  readonly controller = new AbortController();
  readonly events = new EventEmitter().setMaxListeners(64);
  readonly created = Date.now();
  readonly tickets = new Set<Ticket>();
  file?: FileHandle;
  written = 0;
  decodedFile?: FileHandle;
  decodedBytes = 0;
  decodedDone = false;
  readonly seekWindows = new Set<SeekWindow>();
  waveFile?: FileHandle;
  waveWritten = 0;
  pcmBytes = 0;
  readonly buffer = new MiningBuffer();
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
  readonly gains: MiningGains;
  constructor(readonly identity: string, readonly frames: number, readonly track: string) {
    this.gains = new MiningGains(frames);
  }
}
type Pool = { jobs: Map<string, Job>; tickets: Map<string, Ticket>; scheduler: MiningScheduler };
const shared = globalThis as typeof globalThis & { __miningStreams?: Pool };
const pool: Pool = shared.__miningStreams ??= { jobs: new Map(), tickets: new Map(), scheduler: new MiningScheduler(3) };

// All tabs share the rotating HttpOnly cookie. Move only existing state on
// the account service's successful rotation, never on login or client input.
// Every new reader still verifies the current grant, version and deadlines.
export function rotateMiningSession(request: Request, cookies: string[]) {
  const previous = miningSessionCookie(request);
  const replacements = cookies.filter(value => value.startsWith("mqm_refresh_token="));
  if (!previous || replacements.length !== 1) return;
  const next = replacements[0].split(";", 1)[0];
  if (!/^mqm_refresh_token=[A-Za-z0-9_-]{64}$/.test(next) || previous === next) return;
  const before = miningSessionOwner(previous);
  const after = miningSessionOwner(next);
  for (const ticket of pool.tickets.values()) {
    if (ticket.owner === before) ticket.owner = after;
  }
  moveSessionSource(before, after);
}

function drop(ticket: Ticket) {
  pool.tickets.delete(ticket.key);
  ticket.controller.abort();
  const job = ticket.job;
  if (!job) return;
  job.tickets.delete(ticket);
  detachWindow(job, ticket);
  if (!job.tickets.size && job.cacheUntil <= Date.now()) dispose(job);
}
function retire(ticket: Ticket) {
  if (ticket.retired) return;
  if (ticket.cacheRequestedUntil && ticket.cacheRequestedUntil > Date.now()) {
    // A confirmed audible version may still be filling the listener's cache after a track change.
    // A burst of skips must not leave a queue of full-song renders. Keep
    // only the newest unfinished cache writer for this player. Other players
    // sharing its job and already issued download URLs retain their leases.
    for (const old of pool.tickets.values()) {
      if (old !== ticket && old.retired && old.owner === ticket.owner && old.player === ticket.player &&
          old.job && !old.job.done) drop(old);
    }
    ticket.retired = true;
    if (ticket.job) detachWindow(ticket.job, ticket);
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
  for (const window of job.seekWindows) closeWindow(job, window);
  void job.decodedFile?.close().catch(() => {});
  void job.waveFile?.close().catch(() => {});
  void job.file?.close().catch(() => {});
}
async function reserve(job: Job, bytes: number, optional = false) {
  const disk = await statfs(tmpdir());
  job.controller.signal.throwIfAborted();
  const used = [...pool.jobs.values()].reduce((sum, item) => sum + item.reserved, 0);
  // Optional seek files must leave room for three simultaneous ordinary render jobs.
  const live = [...pool.jobs.values()].filter(item => item.reserved > 0).length;
  const headroom = optional ? Math.max(0, 3 - live) * (job.frames * 6 + 1024 * 1024) : 0;
  if (used + bytes + headroom > MAX_BYTES || disk.bavail * disk.bsize < MAX_BYTES + 512 * 1024 ** 2) throw unavailable();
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
async function* decodedFrames(job: Job, first: number, signal: AbortSignal) {
  let pos = first * 8;
  while (true) {
    signal.throwIfAborted();
    while (!job.decodedDone && pos >= job.decodedBytes) await once(job.events, "decoded", { signal });
    if (pos >= job.decodedBytes) return;
    const block = Buffer.allocUnsafe(Math.min(65536, job.decodedBytes - pos));
    const { bytesRead } = await job.decodedFile!.read(block, 0, block.length, pos);
    if (!bytesRead) throw unavailable();
    pos += bytesRead;
    yield block.subarray(0, bytesRead);
  }
}

function closeWindow(job: Job, window: SeekWindow) {
  if (!job.seekWindows.delete(window)) return;
  window.controller.abort();
  for (const t of job.tickets) if (t.seekWindow === window) t.seekWindow = undefined;
  job.reserved -= window.reserved;
  window.reserved = 0;
  void window.file?.close().catch(() => {});
  job.events.emit("progress");
}

function detachWindow(job: Job, ticket: Ticket) {
  const old = ticket.seekWindow;
  ticket.seekWindow = undefined;
  if (old) job.events.emit("progress");
  if (old && !old.readers && ![...job.tickets].some(t => t.seekWindow === old)) closeWindow(job, old);
}

function seekWindow(job: Job, ticket: Ticket, frame: number) {
  // The readiness probe includes one second of read-ahead. Keep four more
  // seconds before it for decoders which round their initial byte request down.
  const first = Math.max(0, frame - 5 * RATE);
  const prefetchUntil = Math.min(job.frames, first + 8 * RATE);
  const shared = [...job.seekWindows].find(w => w.first <= first && first <= w.last + 5 * RATE);
  if (ticket.seekWindow !== shared) detachWindow(job, ticket);
  if (shared) {
    ticket.seekWindow = shared;
    if (prefetchUntil > shared.prefetchUntil) {
      shared.prefetchUntil = prefetchUntil;
      job.events.emit("seekDemand");
    }
    return shared;
  }
  if (!job.decodedFile || first < Math.floor(job.pcmBytes / 6) + SEEK_DISTANCE) return;
  if (job.seekWindows.size >= 3) return;
  const window: SeekWindow = { first, last: first, prefetchUntil, reserved: 0, readers: 0, controller: new AbortController() };
  job.seekWindows.add(window);
  ticket.seekWindow = window;
  const signal = AbortSignal.any([job.controller.signal, window.controller.signal]);
  const start = Math.max(0, Math.floor((first - seekHistoryFrames) / PHASE) * PHASE);
  const bytes = (job.frames - first) * 6;
  void (async () => {
    const file = await reserve(job, bytes, true);
    if (signal.aborted) { job.reserved -= bytes; await file.close(); return; }
    window.file = file;
    window.reserved = bytes;
    let skipped = (first - start) * 6, written = 0;
    // A probe or short range doesn't need a second full-song render. Wait
    // before taking a scheduler slot, and always keep draining worker output.
    async function* seekInput(active: AbortSignal) {
      for await (const block of decodedFrames(job, start, active)) {
        while (!job.done && !window.readers && window.last >= window.prefetchUntil)
          await once(job.events, "seekDemand", { signal: active });
        yield block;
      }
    }
    await renderSeekPcm(seekInput, job.frames - start, signal,
      rendered => pool.scheduler.acquire(() => {
        let cursor = frame / RATE;
        for (const t of job.tickets) if (t.seekWindow === window && !t.demand.paused && t.demand.startedAt)
          cursor = Math.max(cursor, (Date.now() - t.demand.startedAt) / 1000);
        return renderPriority(rendered + start, cursor);
      }, signal),
      async chunk => {
        const skip = Math.min(skipped, chunk.length);
        skipped -= skip;
        if (skip === chunk.length) return;
        const data = chunk.subarray(skip);
        if (written + data.length > bytes) throw unavailable();
        await file.writeFile(data);
        written += data.length;
        window.last = first + Math.floor(written / 6);
        job.events.emit("progress");
      }, job.gains.writer(start, first));
    if (written !== bytes) throw unavailable();
  })().catch(() => closeWindow(job, window));
  return window;
}

async function render(job: Job, url: string, maxBytes: number, reusedSource: boolean) {
  const { signal } = job.controller;
  job.file = await reserve(job, maxBytes);
  const waveSize = 44 + job.frames * 6;
  job.waveFile = await reserve(job, waveSize, true).catch(() => undefined);
  if (job.waveFile) {
    await job.waveFile.writeFile(waveHeader(job.frames));
    job.waveWritten = 44;
  }
  const decodedSize = (job.frames + RATE) * 8;
  job.decodedFile = await reserve(job, decodedSize, true).catch(() => undefined);
  const response = await fetchRecording(url, signal);
  if (reusedSource && [401, 403, 404, 410].includes(response.status)) {
    await response.body?.cancel();
    // The one-shot source was consumed. The existing bounded client retry
    // will recheck authorization and obtain a fresh URL.
    throw new AppError("Expired recording URL", { code: 3107, status: 503, retryable: true, retryAfterSeconds: 1 });
  }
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
    // Let a distant seek fill its first audible buffer before doing more
    // background FLAC work. Other listeners on this track retain their lane.
    while (rendered >= RATE && job.seekWindows.size &&
        [...job.tickets].every(t => t.retired || t.seekWindow) &&
        [...job.seekWindows].some(w => w.last < Math.min(job.frames, w.first + 8 * RATE))) {
      await once(job.events, "progress", { signal });
    }
    const lead = () => {
      let cursor = -1;
      const now = Date.now();
      for (const listener of job.tickets) {
        if (!listener.retired && !listener.demand.paused && !listener.seekWindow)
          cursor = Math.max(cursor, listener.demand.startedAt ? (now - listener.demand.startedAt) / 1000 : 0);
      }
      // Once active streams have 25s in reserve, share spare quanta
      // in FIFO order. Otherwise a long pause could starve indefinitely.
      return cursor < 0 ? 25 : renderPriority(rendered, cursor);
    };
    return pool.scheduler.acquire(lead, signal);
  }, async bytes => {
    if (job.waveFile) {
      if (job.waveWritten + bytes.length > waveSize) throw unavailable();
      await job.waveFile.writeFile(bytes);
      job.waveWritten += bytes.length;
    }
    job.pcmBytes += bytes.length;
    job.buffer.progress(Math.floor(job.pcmBytes / 6), Date.now());
    job.events.emit("progress");
  }, job.decodedFile ? {
    async write(bytes) {
      if (job.decodedBytes + bytes.length > decodedSize) throw unavailable();
      await job.decodedFile!.writeFile(bytes);
      job.decodedBytes += bytes.length;
      job.events.emit("decoded");
    },
    finish() { job.decodedDone = true; job.events.emit("decoded"); },
    read: active => decodedFrames(job, 0, active),
  } : undefined, job.gains.writer());
  if (job.written <= job.audioStart || job.pcmBytes !== job.frames * 6) throw unavailable();
  job.outputMd5 = outputDigest.digest("hex");
  job.done = true;
  job.events.emit("seekDemand");
  // The canonical result now serves future seeks. Active seek readers retain
  // their own window until they change target or retire the ticket.
  job.reserved -= maxBytes - job.written;
  if (!job.seekWindows.size && job.decodedFile) {
    await job.decodedFile.close();
    job.decodedFile = undefined;
    job.reserved -= decodedSize;
  }
  job.events.emit("progress");
}
// Resolve at most one upcoming track per active ticket. No speculative
// download, decoder, render slot or playback ticket. Admission is checked
// again on actual playback, including the grant version and provider mode.
export async function warmNextMining(request: Request, id: string, key: string, next: string, mode: PlayUnblockMode) {
  const ticket = pool.tickets.get(key);
  if (!ticket || ticket.id !== id || next === id || !/^[1-9]\d{0,19}$/.test(next) || ticket.warmedNext) return;
  const grant = await session(request);
  if (!ticket.demand.startedAt || ticket.retired || ticket.warmedNext || ticket.until <= Date.now() ||
      ticket.owner !== grant.owner || ticket.version !== grant.version || ticket.controller.signal.aborted) return;
  ticket.warmedNext = true;
  const signal = AbortSignal.any([request.signal, ticket.controller.signal, AbortSignal.timeout(10000)]);
  const source = await runMusicRequest(new Request("https://mining.invalid/mining/warm", { signal }), () =>
    getPlaySource(next, { level: "hires", unblockMode: mode, forMining: true }), ticket.owner.slice(0, 16));
  if (!signal.aborted && !ticket.retired && ticket.until > Date.now() && grant.until > Date.now() && mediaAddress(source.url))
    rememberSessionSource(request, next, grant.version, mode, source, 30000);
}

async function resolveRecording(ticket: Ticket) {
  const signal = ticket.controller.signal;
  const request = new Request("https://mining.invalid/play-url", { signal });
  const recent = recentSessionSource(ticket.owner, ticket.id, ticket.version, ticket.mode, true);
  const source = recent && mediaAddress(recent.url) ? recent : await runMusicRequest(request, async () => {
    const selected = await getPlaySource(ticket.id, { level: "hires", unblockMode: ticket.mode, forMining: true });
    if (mediaAddress(selected.url) || ticket.mode === "force_off") return selected;
    return getPlaySource(ticket.id, { level: "hires", unblockMode: "force_off", forMining: true });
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
      if (now - worker.created > MAX_AGE || (!worker.done && worker.buffer.stalled(now)) ||
          (worker.cacheUntil <= now && worker.bufferedUntil <= now && !worker.readers && ![...worker.tickets].some(t => t.waiters) && now - worker.lastUsed > 60_000)) dispose(worker);
    }, 1000);
    timer.unref();
    worker.controller.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    void render(job, url, maxBytes, source === recent).catch(error => dispose(worker, error));
  }
  ticket.job = job;
  job.tickets.add(ticket);
  job.events.emit("progress");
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
    const current: Ticket = { ...grant, id, mode, player, until: Math.min(grant.until, Date.now() + MAX_AGE),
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
      sampleRate: 48000, durationMs: job.frames / 48, growing: !job.done, seekPreparation: true, transientBuffer: true,
      ...(Number.isFinite(grant.until) && { playbackUntil: grant.until }),
      bufferPreparation: !job.done && !job.buffer.ready(job.frames, Date.now()), renderVersion: "mining-session-flac-v1",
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

// Read only an existing playback ticket. Inspection must not start rendering,
// wake the scheduler, extend retention, or count as playback.
export async function sessionGains(request: Request, id: string, key: string, start: number) {
  const ticket = pool.tickets.get(key);
  if (!ticket?.job || ticket.retired || ticket.id !== id) throw unavailable();
  const grant = await session(request);
  if (ticket.owner !== grant.owner || ticket.version !== grant.version || ticket.until <= Date.now() ||
      ticket.controller.signal.aborted || ticket.retired || ticket.job.controller.signal.aborted) throw unavailable();
  return ticket.job.gains.read(start);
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
  const base = spool ? { read: readWave } : pcm?.file ?? { read: readFlac };
  let selectedWindow: SeekWindow | null | undefined;
  const mediaFile = { async read(buffer: Buffer, offset: number, length: number, position: number) {
    if (wave && selectedWindow === undefined && position >= 44) {
      const w = ticket.seekWindow;
      selectedWindow = w && position >= 44 + w.first * 6 && job.seekWindows.has(w) ? w : null;
      if (selectedWindow && ++selectedWindow.readers === 1) job.events.emit("seekDemand");
    }
    const window = selectedWindow;
    if (window && job.seekWindows.has(window)) {
      while (position >= 44 + window.last * 6 && window.last < job.frames && job.seekWindows.has(window))
        await once(job.events, "progress", { signal });
      if (window.file && job.seekWindows.has(window))
        return window.file.read(buffer, offset, Math.min(length, Math.max(0, 44 + window.last * 6 - position)), position - 44 - window.first * 6);
    }
    return base.read(buffer, offset, length, position);
  } };
  let deliveredEnd = 0;
  return { size: spool ? 44 + job.frames * 6 : pcm?.size ?? (job.done ? job.written : undefined),
    async prepareBuffer() {
      const timeout = AbortSignal.timeout(5000);
      const wait = AbortSignal.any([signal, timeout]);
      const ready = () => job.done || job.buffer.ready(job.frames, Date.now());
      try {
        while (!ready()) await once(job.events, "progress", { signal: wait });
      } catch (error) {
        signal.throwIfAborted();
        if (!timeout.aborted) throw error;
      }
      return { ready: ready(), frames: Math.floor(job.pcmBytes / 6) };
    },
    async prepareSeek(frame: number) {
      if (!Number.isSafeInteger(frame) || frame < 1 || frame > job.frames) throw unavailable();
      ticket.demand.openRange(44 + frame * 6, Date.now());
      const window = !job.done ? seekWindow(job, ticket, frame) : undefined;
      const ready = () => Math.max(Math.floor(job.pcmBytes / 6),
        window && job.seekWindows.has(window) && window.last >= frame ? window.last : 0);
      const timeout = AbortSignal.timeout(5000);
      const wait = AbortSignal.any([signal, timeout]);
      try {
        while (!job.done && ready() < frame) await once(job.events, "progress", { signal: wait });
      } catch (error) {
        signal.throwIfAborted();
        if (!timeout.aborted) throw error;
      }
      return Math.min(job.frames, ready());
    },
    async complete() {
      while (!job.done) await once(job.events, "progress", { signal });
      return job.written;
    },
    async waitForRange(first: number, last: number) {
      // Coalesce reads at the live edge, without holding a reconnect for EOF.
      const target = Math.min(last + 1, first + 128 * 1024);
      while (!job.done && job.written < target) await once(job.events, "progress", { signal });
      return { bytes: job.written, done: job.done };
    },
    deadline: () => Math.min(grant.until, ticket.until), retentionSignal: ticket.controller.signal,
    file: {
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        if (!deliveredEnd) {
          ticket.demand.startedAt ||= Date.now();
          if (wave && length > 1024) {
            ticket.demand.openRange(position, Date.now());
            const at = Math.floor((position - 44) / 6);
            if (!job.done && at > job.pcmBytes / 6 + SEEK_DISTANCE + 5 * RATE &&
                !(ticket.seekWindow && job.seekWindows.has(ticket.seekWindow) &&
                  at >= ticket.seekWindow.first && at <= ticket.seekWindow.last + 5 * RATE))
              seekWindow(job, ticket, Math.min(job.frames, at + RATE));
          }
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
      if (selectedWindow) {
        selectedWindow.readers--;
        if (!selectedWindow.readers && ![...job.tickets].some(t => t.seekWindow === selectedWindow))
          closeWindow(job, selectedWindow);
      }
      if (pcm) await pcm.close();
    } };
}

export async function updateMiningPlayback(request: Request, id: string, key: string, paused: boolean, position: number, order: number) {
  const ticket = pool.tickets.get(key);
  if (!ticket?.job || ticket.id !== id || !Number.isSafeInteger(position) || position < 0 || position > ticket.job.frames / 48) return;
  const grant = await session(request);
  if (ticket.owner !== grant.owner || ticket.version !== grant.version || ticket.retired || ticket.until <= Date.now() ||
      ticket.controller.signal.aborted || ticket.job.done) return;
  ticket.demand.update(position, paused, Date.now(), order);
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
  if (!ticket.cacheApproved) {
    const source = await runMusicRequest(new Request(request.url, { signal }), () =>
      getPlaySource(id, { level: "hires", unblockMode: ticket.mode, forOffline: true }), ticket.owner.slice(0, 16));
    const offline = source.offline;
    if (source.trackId !== id || source.access !== "free" || source.preview !== false || source.restrictionReason ||
        !offline || !officialAudioHttpsUrl(offline.url)) throw unavailable();
    // Rejected/offline-ineligible lookups must not keep a skipped render
    // competing with the next song. Retain only a live, eligible writer.
    signal.throwIfAborted();
    ticket.cacheRequestedUntil ??= Math.min(ticket.until, Date.now() + 120000);
    ticket.cacheWriters = (ticket.cacheWriters ?? 0) + 1;
    try {
      while (!job.done) await once(job.events, "progress", { signal });
      signal.throwIfAborted();
      if (job.inputMd5 !== offline.md5 || job.written > 256 * 1024 ** 2) throw unavailable();
      ticket.cacheApproved = true;
    } finally {
      if (!--ticket.cacheWriters && !ticket.cacheApproved) {
        ticket.cacheRequestedUntil = undefined;
        if (ticket.retired) drop(ticket);
      }
    }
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
