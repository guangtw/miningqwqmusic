import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { failure, success } from "@/src/lib/api-response";
import { createTraceId } from "@/src/lib/trace";

// The directory is an operator-provisioned catalog of public, redistributable
// recordings. Nothing in this module can resolve a catalog song or fetch a URL.
const VERSION = "mining-b-48k-v1";
const RATE = 48000;
const FRAME_BYTES = 6;
const BLOCK = 64 * 1024;
const MAX_FRAMES = RATE * 480;
const MAX_READERS = 32;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DIGEST = /^[0-9a-f]{64}$/;
let readers = 0;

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
const verified = new Map<string, string>();
const checking = new Map<string, Promise<string>>();

function unavailable() {
  return new Error("Mining asset unavailable");
}

function inside(root: string, file: string) {
  return file === root || file.startsWith(root + path.sep);
}

async function openCatalogFile(name: string) {
  if (process.platform !== "win32") return open(name, READ_FLAGS);
  // Windows does not enforce O_NOFOLLOW on open. Check the directory
  // entry before and after opening, and require the same regular file.
  const before = await lstat(name, { bigint: true });
  if (!before.isFile()) throw unavailable();
  const file = await open(name, constants.O_RDONLY);
  try {
    const current = await lstat(name, { bigint: true });
    const opened = await file.stat({ bigint: true });
    if (!current.isFile() || !opened.isFile() ||
        before.dev !== opened.dev || before.ino !== opened.ino ||
        current.dev !== opened.dev || current.ino !== opened.ino) throw unavailable();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readGrant(id: string, eq: boolean) {
  const configured = process.env.MINING_RENDER_DIR;
  if (!configured || !path.isAbsolute(configured) || !/^[0-9]{1,20}$/.test(id)) throw unavailable();
  const root = await realpath(configured);
  if (inside(path.resolve("public"), root) || inside(path.resolve(".next/static"), root)) throw unavailable();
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

async function openAsset(id: string, eq: boolean, expectedHash?: string): Promise<Asset> {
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

// The resolver and media URL both recheck the grant so withdrawal covers
// direct GETs and seeks too. A stale URL can never serve a newer recording.
export async function miningSource(id: string, eq: string | null) {
  const traceId = createTraceId();
  let reserved = false;
  try {
    if ((eq !== "0" && eq !== "1") || readers >= MAX_READERS) throw unavailable();
    readers++;
    reserved = true;
    const { file, grant } = await openAsset(id, eq === "1");
    await file.close();
    const response = success({
      trackId: id, eq: grant.eq, preview: false, frames: grant.frames,
      sampleRate: RATE, durationMs: grant.frames * 1000 / RATE, renderVersion: VERSION,
      url: "/api/music/track/" + id + "/mining/" + eq + "-" + grant.sha256 + ".wav"
    }, traceId);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch {
    const response = failure({ code: 3107, message: "这首歌的 Mining 云端音频暂不可用。", status: 503, traceId });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } finally {
    if (reserved) readers--;
  }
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
  if (readers >= MAX_READERS) return new Response(null, { status: 503, headers });
  readers++;
  let file: FileHandle | undefined;
  let released = false;
  let streaming = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  function release() {
    if (released) return;
    released = true;
    readers--;
    clearTimeout(idleTimer);
    request.signal.removeEventListener("abort", abort);
    void file?.close().catch(() => {});
  }
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  function abort() {
    controller?.error(new Error("Mining audio read cancelled"));
    release();
  }
  try {
    const match = /^([01])-([0-9a-f]{64})\.wav$/.exec(name);
    if (!match) throw unavailable();
    const asset = await openAsset(id, match[1] === "1", match[2]);
    file = asset.file;
    const size = asset.size;
    const etag = '"' + asset.grant.sha256 + '"';
    const ifRange = request.headers.get("if-range");
    const range = !ifRange || ifRange === etag ? request.headers.get("range") : null;
    let start = 0, end = size - 1;
    headers.set("Accept-Ranges", "bytes");
    headers.set("ETag", etag);
    if (range !== null) {
      const interval = byteRange(range, size);
      if (!interval) {
        headers.set("Content-Range", "bytes */" + size);
        return new Response(null, { status: 416, headers });
      }
      [start, end] = interval;
      headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
    }
    headers.set("Content-Type", "audio/wav");
    headers.set("Content-Length", String(end - start + 1));
    const status = range === null ? 200 : 206;
    if (request.method === "HEAD") return new Response(null, { status, headers });
    request.signal.throwIfAborted();
    // One bounded chunk per pull. Stop on client disconnect, response-body
    // cancellation or a stalled consumer rather than buffering a whole song.
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        idleTimer = setTimeout(abort, 60000);
        idleTimer.unref();
        request.signal.addEventListener("abort", abort, { once: true });
      },
      async pull(c) {
        try {
          const block = Buffer.allocUnsafe(Math.min(BLOCK, end - start + 1));
          const { bytesRead } = await asset.file.read(block, 0, block.length, start);
          if (released) return;
          if (!bytesRead) throw unavailable();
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
    });
    const response = new Response(body, { status, headers });
    streaming = true;
    return response;
  } catch {
    return new Response(null, { status: 404, headers });
  } finally {
    if (!streaming) release();
  }
}
