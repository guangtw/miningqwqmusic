import { AppError } from "@/src/lib/errors";
import { miningCacheManifest, openMiningCache, openSessionMining, prepareSessionMining } from "./session-mining";
import { toPlayUnblockMode } from "@/src/lib/music-playback-auth";
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { openCatalogFile, privateCatalogRoot } from "./mining-files";
import { authorizeMaster } from "./mining-master";
import { prepareMining, openPreparedMining } from "./mining-jobs";
import path from "node:path";
import { failure, success } from "@/src/lib/api-response";
import { createTraceId } from "@/src/lib/trace";

// Public prebuilt files and on-demand masters are operator-provisioned catalogs.
// Neither path accepts a listener-supplied media URL.
const VERSION = "mining-b-48k-v1";
const RATE = 48000;
const FRAME_BYTES = 6;
const BLOCK = 64 * 1024;
const MAX_FRAMES = RATE * 480;
const MAX_READERS = 32;
const DIGEST = /^[0-9a-f]{64}$/;
// A Next process can load the resolver and Range route in separate bundles.
type ReaderBudget = { active: number; verified: Map<string, string>; checking: Map<string, Promise<string>> };
const server = globalThis as typeof globalThis & { __miningReaderBudget?: ReaderBudget };
const budget = server.__miningReaderBudget ??= { active: 0, verified: new Map(), checking: new Map() };

type Grant = {
  trackId: string;
  eq: boolean;
  frames: number;
  sha256: string;
  sourceSha256: string;
  version: string;
  rights: "owned" | "synthetic";
  audience: "public";
};

type Asset = { grant: Grant; file: FileHandle; size: number };
const { verified, checking } = budget;

function unavailable() {
  return new Error("Mining asset unavailable");
}

async function readGrant(id: string, eq: boolean) {
  const configured = process.env.MINING_RENDER_DIR;
  if (!/^[0-9]{1,20}$/.test(id)) throw unavailable();
  const root = await privateCatalogRoot(configured);
  const manifest = await openCatalogFile(path.join(root, id + "-" + Number(eq) + ".json"));
  try {
    const info = await manifest.stat();
    if (!info.isFile() || info.size < 1 || info.size > 4096) throw unavailable();
    const data = Buffer.alloc(info.size);
    if ((await manifest.read(data, 0, data.length, 0)).bytesRead !== data.length) throw unavailable();
    const grant: Grant = JSON.parse(data.toString("utf8"));
    if (!grant || grant.version !== VERSION || grant.trackId !== id || grant.eq !== eq ||
        grant.audience !== "public" || !["synthetic", "owned"].includes(grant.rights) ||
        !Number.isSafeInteger(grant.frames) || grant.frames < 1 || grant.frames > MAX_FRAMES ||
        ![grant.sha256, grant.sourceSha256].every(value => typeof value === "string" && DIGEST.test(value))) throw unavailable();
    return { root, grant };
  } finally {
    await manifest.close();
  }
}

async function hashFile(file: FileHandle, size: number) {
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(BLOCK);
  const deadline = Date.now() + 15000;
  for (let pos = 0; pos < size;) {
    if (Date.now() >= deadline) throw unavailable();
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - pos), pos);
    if (!bytesRead) throw unavailable();
    hash.update(block.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return hash.digest("hex");
}

async function verifiedDigest(file: FileHandle, identity: string, size: number) {
  const known = verified.get(identity);
  if (known) return known;
  let job = checking.get(identity);
  if (!job) {
    if (checking.size >= 2) throw unavailable();
    job = hashFile(file, size).then(hash => {
      if (verified.size >= 128) verified.delete(verified.keys().next().value!);
      verified.set(identity, hash);
      return hash;
    }).finally(() => checking.delete(identity));
    checking.set(identity, job);
  }
  return job;
}

async function openPublishedAsset(id: string, eq: boolean, expectedHash?: string): Promise<Asset> {
  const { grant, root } = await readGrant(id, eq);
  if (expectedHash && grant.sha256 !== expectedHash) throw unavailable();
  const file = await openCatalogFile(path.join(root, grant.sha256 + ".wav"));
  try {
    const info = await file.stat({ bigint: true });
    const size = 44 + FRAME_BYTES * grant.frames;
    if (!info.isFile() || info.size !== BigInt(size)) throw unavailable();
    const h = Buffer.alloc(44);
    if ((await file.read(h, 0, h.length, 0)).bytesRead !== h.length ||
        h.toString("ascii", 0, 4) !== "RIFF" || h.readUInt32LE(4) !== size - 8 ||
        h.toString("ascii", 8, 16) !== "WAVEfmt " || h.readUInt32LE(16) !== 16 ||
        h.readUInt16LE(20) !== 1 || h.readUInt16LE(22) !== 2 || h.readUInt32LE(24) !== RATE ||
        h.readUInt32LE(28) !== RATE * FRAME_BYTES || h.readUInt16LE(32) !== FRAME_BYTES ||
        h.readUInt16LE(34) !== 24 || h.toString("ascii", 36, 40) !== "data" ||
        h.readUInt32LE(40) !== size - 44) throw unavailable();
    const identity = [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
    if (await verifiedDigest(file, identity, size) !== grant.sha256) throw unavailable();
    return { file, size, grant };
  } catch (e) {
    await file.close();
    throw e;
  }
}

// Master mode is exclusive. Missing or revoked entries must never fall through
// to a legacy public grant, including when serving an already known media URL.
export async function miningSource(request: Request, id: string, eqParam: string | null) {
  const traceId = createTraceId();
  let reserved = false;
  try {
    if ((eqParam !== "0" && eqParam !== "1") || budget.active >= MAX_READERS) throw unavailable();
    budget.active++;
    reserved = true;
    const eq = eqParam === "1";
    if (eq && !process.env.MINING_MASTER_DIR && !process.env.MINING_RENDER_DIR) {
      const mode = toPlayUnblockMode(new URL(request.url).searchParams.get("unblockMode")) ?? "auto";
      const data = await prepareSessionMining(request, id, mode);
      const response = success(data, traceId);
      response.headers.set("Cache-Control", "private, no-store");
      return response;
    }
    let result: { frames: number; sha256: string; audience: "public" | "playback-authorized" };
    if (process.env.MINING_MASTER_DIR) {
      const allowed = await authorizeMaster(request, id);
      request.signal.throwIfAborted();
      const job = await prepareMining(allowed.master, eq, allowed.recheck);
      if (Date.now() >= allowed.deliverUntil || !await allowed.recheck()) throw unavailable();
      if (job.status === "pending") {
        const response = success({ state: "preparing", retryAfterMs: 1000 }, traceId, "准备中", 202);
        response.headers.set("Cache-Control", "private, no-store");
        response.headers.set("Retry-After", "1");
        return response;
      }
      if (job.status !== "ready") {
        const messages = { busy: "Mining 处理队列已满，请稍后重试。", storage: "Mining 缓存空间不足或正在使用，请稍后重试。",
          timeout: "Mining 整曲处理超时，请稍后重试。", unavailable: "本曲的 Mining 成品暂不可用。" };
        const response = failure({ code: 3107, message: messages[job.status], status: 503, traceId });
        response.headers.set("Cache-Control", "private, no-store");
        return response;
      }
      result = { frames: allowed.master.frames, sha256: job.sha256, audience: allowed.audience };
    } else {
      const asset = await openPublishedAsset(id, eq);
      await asset.file.close();
      result = asset.grant;
    }
    const { frames, sha256, audience } = result;
    const response = success({
      trackId: id, eq, audience, preview: false, frames, sampleRate: RATE,
      durationMs: frames * 1000 / RATE, renderVersion: VERSION,
      url: "/api/music/track/" + id + "/mining/" + eqParam + "-" + sha256 + ".wav"
    }, traceId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    const temporary = error instanceof AppError ? error.retryable :
      error instanceof Error && (error.name === "TimeoutError" || error.message === "fetch failed");
    // Source lookup failures may be cached for five seconds by the provider.
    const delay = error instanceof AppError ? Math.max(error.code === 3107 ? 1 : 5, error.retryAfterSeconds ?? 1) : 1;
    const response = failure({ code: 3107, message: "这首歌的 Mining 云端音频暂不可用。", status: 503, traceId,
      ...(temporary && !request.signal.aborted ? { retryable: true, retryAfterSeconds: delay } : {}) });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } finally {
    if (reserved) budget.active--;
  }
}

async function openAudio(request: Request, id: string, eq: boolean, expected: string) {
  if (!process.env.MINING_MASTER_DIR) {
    const { file, size } = await openPublishedAsset(id, eq, expected);
    return { file, size, deadline: () => Infinity, retentionSignal: undefined, release: () => file.close() };
  }
  const allowed = await authorizeMaster(request, id);
  const asset = await openPreparedMining(allowed.master, eq, expected);
  const deadline = () => Math.min(allowed.deliverUntil, asset.retentionDeadline());
  if (asset.sha256 !== expected || asset.size !== 44 + FRAME_BYTES * allowed.master.frames ||
      !await allowed.recheck() || asset.retentionSignal.aborted || Date.now() >= deadline()) {
    await asset.release();
    throw unavailable();
  }
  return { ...asset, deadline };
}

function byteRange(value: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  if (!match[1]) return last > 0 ? [Math.max(size - last, 0), size - 1] : null;
  const end = match[2] ? Math.min(last, size - 1) : size - 1;
  return first <= end ? [first, end] : null;
}

export async function miningAudio(request: Request, id: string, name: string) {
  const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  if (budget.active >= MAX_READERS) return new Response(null, { status: 503, headers });
  budget.active++;
  let closeAsset: (() => Promise<void>) | undefined;
  let released = false;
  let streaming = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let permissionTimer: ReturnType<typeof setTimeout> | undefined;
  let retentionSignal: AbortSignal | undefined;
  function release() {
    if (released) return;
    released = true;
    budget.active--;
    clearTimeout(idleTimer);
    clearTimeout(permissionTimer);
    retentionSignal?.removeEventListener("abort", abort);
    request.signal.removeEventListener("abort", abort);
    void closeAsset?.().catch(() => {});
  }
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  function abort() {
    controller?.error(new Error("Mining audio read cancelled"));
    release();
  }
  try {
    const match = /^([01]|session|cache)-([0-9a-f]{64})\.(wav|flac)$/.exec(name);
    if (!match) throw unavailable();
    const sessionAudio = match[1] === "session";
    const cached = match[1] === "cache";
    if (cached ? match[3] !== "flac" : !sessionAudio && match[3] !== "wav") throw unavailable();
    if (new URL(request.url).searchParams.get("cache") === "manifest") {
      if (!sessionAudio || match[3] !== "flac") throw unavailable();
      const data = await miningCacheManifest(request, id, match[2]);
      return Response.json({ code: 0, data }, { headers });
    }
    const asset = cached ? openMiningCache(id, match[2]) : sessionAudio ? await openSessionMining(request, id, match[2], match[3] === "wav") : await openAudio(request, id, match[1] === "1", match[2]);
    closeAsset = asset.release;
    retentionSignal = asset.retentionSignal;
    retentionSignal?.throwIfAborted();
    if (Date.now() >= asset.deadline()) throw unavailable();
    const seekFrame = new URL(request.url).searchParams.get("seekFrame");
    if (new URL(request.url).searchParams.get("buffer") === "1") {
      if (!sessionAudio || match[3] !== "flac" || request.method !== "HEAD" || seekFrame !== null || !("prepareBuffer" in asset)) throw unavailable();
      const { ready, frames } = await asset.prepareBuffer();
      if (Date.now() >= asset.deadline()) throw unavailable();
      headers.set("X-Mining-Rendered-Frames", String(frames));
      return new Response(null, { status: ready ? 204 : 202, headers });
    }
    if (seekFrame !== null) {
      if (!sessionAudio || match[3] !== "flac" || request.method !== "HEAD" || !/^\d{1,9}$/.test(seekFrame) || !("prepareSeek" in asset)) throw unavailable();
      const frames = await asset.prepareSeek(Number(seekFrame));
      if (Date.now() >= asset.deadline()) throw unavailable();
      headers.set("X-Mining-Rendered-Frames", String(frames));
      return new Response(null, { status: frames >= Number(seekFrame) ? 204 : 202, headers });
    }
    let size = asset.size;
    const etag = '"' + match[2] + (sessionAudio ? "." + match[3] : "") + '"';
    const ifRange = request.headers.get("if-range");
    const range = !ifRange || ifRange === etag ? request.headers.get("range") : null;
    // A decoder reconnecting after the first few packets already knows the
    // byte offset. Only suffix ranges and explicit indexing need the final size.
    let partialEnd: number | undefined;
    if (size === undefined && "complete" in asset) {
      if (new URL(request.url).searchParams.get("indexed") === "1") size = await asset.complete();
      else if (range && !/^bytes=0-$/i.test(range)) {
        const offset = /^bytes=(\d+)-(\d*)$/i.exec(range);
        if (offset) {
          const first = Number(offset[1]);
          const last = offset[2] ? Number(offset[2]) : Number.MAX_SAFE_INTEGER;
          if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first)
            return new Response(null, { status: 416, headers });
          const available = await asset.waitForRange(first, last);
          if (available.done) size = available.bytes;
          else partialEnd = Math.min(last, available.bytes - 1);
        } else if (/^bytes=-[1-9]\d*$/i.test(range)) size = await asset.complete();
        else return new Response(null, { status: 416, headers });
        if (Date.now() >= asset.deadline()) throw unavailable();
      }
    }
    let start = 0, end = size === undefined ? Infinity : size - 1;
    headers.set("Accept-Ranges", "bytes");
    headers.set("ETag", etag);
    let partial = false;
    if (range !== null && (size !== undefined || partialEnd !== undefined)) {
      partial = true;
      const interval = byteRange(range, size ?? (partialEnd! + 1));
      if (!interval) {
        headers.set("Content-Range", "bytes */" + size);
        return new Response(null, { status: 416, headers });
      }
      [start, end] = interval;
      headers.set("Content-Range", "bytes " + start + "-" + end + "/" + (size ?? "*"));
    }
    headers.set("Content-Type", match[3] === "flac" ? "audio/flac" : "audio/wav");
    headers.set("X-Accel-Buffering", "no");
    if (Number.isFinite(end)) headers.set("Content-Length", String(end - start + 1));
    const status = partial ? 206 : 200;
    if (request.method === "HEAD") return new Response(null, { status, headers });
    request.signal.throwIfAborted();
    // One bounded chunk per pull. Stop on client disconnect, response-body
    // cancellation or a stalled consumer rather than buffering a whole song.
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        idleTimer = setTimeout(abort, 60000);
        idleTimer.unref();
        const remaining = asset.deadline() - Date.now();
        // A paused consumer may never pull again. Expire its reader independently
        // of activity. The cache signal also applies a subsequently shorter lease.
        if (Number.isFinite(remaining)) {
          permissionTimer = setTimeout(abort, Math.max(0, remaining));
          permissionTimer.unref();
        }
        retentionSignal?.addEventListener("abort", abort, { once: true });
        request.signal.addEventListener("abort", abort, { once: true });
      },
      async pull(c) {
        try {
          if (Date.now() >= asset.deadline()) throw unavailable();
          const block = Buffer.allocUnsafe(Math.min(BLOCK, end - start + 1));
          const { bytesRead } = await asset.file.read(block, 0, block.length, start);
          if (released) return;
          if (!bytesRead && end === Infinity) { c.close(); release(); return; }
          if (!bytesRead || Date.now() >= asset.deadline()) throw unavailable();
          start += bytesRead;
          idleTimer?.refresh();
          c.enqueue(block.subarray(0, bytesRead));
          if (start > end) {
            c.close();
            release();
          }
        } catch (e) {
          c.error(e);
          release();
        }
      },
      cancel: release
    }, { highWaterMark: 0 });
    const response = new Response(body, { status, headers });
    streaming = true;
    return response;
  } catch {
    return new Response(null, { status: 404, headers });
  } finally {
    if (!streaming) release();
  }
}
