import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readdir, readFile, rename, rm, statfs, utimes, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { privateCatalogRoot } from "./mining-files";

export type MiningMaster = { path: string; sourceSha256: string; frames: number; retainUntilMs: number };
type JobFailure = "busy" | "storage" | "timeout" | "unavailable";
class StorageLimit extends Error {}
type Selection = { status: "ready"; sha256: string } | { status: "pending" | JobFailure };
type Receipt = { version: string; eq: boolean; sourceSha256: string; frames: number; sha256: string; bytes: number };
type Metadata = Receipt & { retainUntilMs: number };
type Entry = { meta: Metadata; lastUsed: number; protectUntil: number; retention: AbortController; readers: Set<() => Promise<void>>; identity: string };
type Job = { master: MiningMaster; eq: boolean; check: () => Promise<boolean>; deadline: number; cancel: AbortController };
type Runner = (master: MiningMaster, eq: boolean, output: string, owner: number, signal: AbortSignal) => Promise<Receipt>;

const VERSION = "mining-b-48k-v1";
const HASH = /^[a-f0-9]{64}$/;
const MAX_FRAMES = 48_000 * 480;
const MAX_ENTRIES = 64;
const MAX_JOBS = 4; // one active and at most three waiting
const JOB_MS = 45_000;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OVERHEAD = 32 * 1024; // allocation rounding, directory, small receipt and metadata update
const SCRATCH_BYTES = 16 * 1024 * 1024;
const outputSize = (frames: number) => 44 + 6 * frames;
const cacheKey = (sha: string, eq: boolean) => createHash("sha256").update(VERSION + "/" + sha + "/" + Number(eq)).digest("hex");
const unavailable = () => new Error("Mining render unavailable");
const validFrames = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= MAX_FRAMES;

function validMaster(master: MiningMaster) {
  return path.isAbsolute(master.path) && HASH.test(master.sourceSha256) && validFrames(master.frames) &&
    Number.isSafeInteger(master.retainUntilMs) && master.retainUntilMs > Date.now();
}

function validReceipt(r: Receipt, key: string) {
  return r && r.version === VERSION && typeof r.eq === "boolean" && HASH.test(r.sourceSha256) &&
    HASH.test(r.sha256) && validFrames(r.frames) && r.bytes === outputSize(r.frames) && cacheKey(r.sourceSha256, r.eq) === key;
}

async function fileIdentity(file: FileHandle, size: number) {
  const info = await file.stat({ bigint: true });
  if (!info.isFile() || info.size !== BigInt(size)) throw unavailable();
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function verifyWave(filename: string, meta: Receipt) {
  const file = await open(filename, FILE_FLAGS);
  try {
    const identity = await fileIdentity(file, meta.bytes);
    const block = Buffer.allocUnsafe(128 * 1024);
    const hash = createHash("sha256");
    const deadline = Date.now() + 15_000;
    for (let at = 0; at < meta.bytes;) {
      const count = Math.min(meta.bytes - at, block.length);
      if (Date.now() >= deadline || (await file.read(block, 0, count, at)).bytesRead !== count) throw unavailable();
      if (at === 0 && (block.toString("ascii", 0, 4) !== "RIFF" || block.readUInt32LE(4) !== meta.bytes - 8 ||
        block.toString("ascii", 8, 16) !== "WAVEfmt " || block.readUInt32LE(16) !== 16 ||
        block.readUInt16LE(20) !== 1 || block.readUInt16LE(22) !== 2 || block.readUInt32LE(24) !== 48000 ||
        block.readUInt32LE(28) !== 288000 || block.readUInt16LE(32) !== 6 || block.readUInt16LE(34) !== 24 ||
        block.toString("ascii", 36, 40) !== "data" || block.readUInt32LE(40) !== meta.bytes - 44)) throw unavailable();
      hash.update(block.subarray(0, count));
      at += count;
    }
    if (hash.digest("hex") !== meta.sha256 || identity !== await fileIdentity(file, meta.bytes)) throw unavailable();
    return identity;
  } finally { await file.close(); }
}

// Browser profiles and Playwright temporary files share the same staging volume.
async function checkScratch(root: string) {
  let bytes = 0, files = 0;
  const dirs = [root];
  while (dirs.length) {
    const folder = dirs.pop()!;
    const entries = await opendir(folder);
    for await (const entry of entries) {
      const file = path.join(folder, entry.name);
      let info;
      try { info = await lstat(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      bytes += Math.max(info.size, (info.blocks || 0) * 512);
      if (++files > 4096 || bytes > SCRATCH_BYTES) throw new StorageLimit();
      if (info.isDirectory()) dirs.push(file);
    }
  }
}

const spawnRenderer: Runner = (master, eq, output, owner, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV, MINING_RENDER_LOCK_DIR: path.dirname(output), TMPDIR: path.join(path.dirname(output), "scratch") };
  for (const key of ["PATH", "HOME", "LANG", "MINING_RENDER_CHROMIUM", "PLAYWRIGHT_BROWSERS_PATH", "LD_LIBRARY_PATH"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [path.resolve("ops/scripts/render-mining.mjs"), "--input", master.path, "--output", output,
    "--eq", eq ? "on" : "off", "--source-sha256", master.sourceSha256, "--frames", String(master.frames)], {
    env, stdio: ["ignore", "pipe", "ignore", owner, "ipc"]
  });
  let receipt = "", forced: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    forced ??= setTimeout(() => child.kill("SIGKILL"), 3000);
    forced.unref();
  };
  signal.addEventListener("abort", stop, { once: true });
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    if (receipt.length + chunk.length > 8192) { stop(); return; }
    receipt += chunk;
  });
  child.once("error", reject);
  child.once("close", code => {
    signal.removeEventListener("abort", stop);
    clearTimeout(forced);
    try {
      signal.throwIfAborted();
      if (code !== 0) throw unavailable();
      resolve(JSON.parse(receipt));
    } catch (error) { reject(error); }
  });
});

const runCLI: Runner = async (master, eq, output, owner, signal) => {
  const scratch = path.join(path.dirname(output), "scratch");
  await mkdir(scratch, { mode: 0o700 });
  const limit = new AbortController();
  const combined = AbortSignal.any([signal, limit.signal]);
  let checking: Promise<void> | undefined;
  const timer = setInterval(() => {
    checking ??= checkScratch(scratch).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") limit.abort(error);
    }).finally(() => { checking = undefined; });
  }, 1000);
  timer.unref();
  try {
    const receipt = await spawnRenderer(master, eq, output, owner, combined);
    limit.signal.throwIfAborted();
    return receipt;
  } catch (error) {
    limit.signal.throwIfAborted();
    throw error;
  } finally {
    clearInterval(timer);
    await checking;
    await rm(scratch, { recursive: true, force: true });
  }
};

export class MiningJobCache {
  private entries = new Map<string, Entry>();
  private jobs = new Map<string, Job>();
  private failures = new Map<string, { until: number; status: JobFailure }>();
  private tail: Promise<unknown> = Promise.resolve();
  private pumping = false;
  private timer?: ReturnType<typeof setTimeout>;

  private constructor(private dir: string, private lock: FileHandle, private limit: number, private minFree: number, private run: Runner) {}

  static async start(root: string, limit: number, minFree: number, run: Runner = runCLI) {
    if (process.platform !== "linux" ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > 2 * 1024 ** 3 ||
        !Number.isSafeInteger(minFree) || minFree < 0) throw unavailable();
    const dir = path.join(await privateCatalogRoot(root), "mining-jobs-v1");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = await open(dir, FILE_FLAGS | constants.O_DIRECTORY);
    try {
      const info = await lock.stat();
      if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw unavailable();
      // flock(1) locks the inherited open file description. Both the API owner
      // and its active CLI hold it, including while an orphaned CLI is stopping.
      const acquired = spawnSync("flock", ["-xn", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd], timeout: 3000 });
      if (acquired.status === 75) throw Object.assign(unavailable(), { code: "CACHE_IN_USE" });
      if (acquired.status !== 0) throw unavailable();
      const manager = new MiningJobCache(dir, lock, limit, minFree, run);
      await manager.restore();
      return manager;
    } catch (error) { await lock.close(); throw error; }
  }

  private reservation(frames: number) {
    return outputSize(frames) + OVERHEAD + (this.run === runCLI ? SCRATCH_BYTES : 0);
  }

  private folder(key: string) { return path.join(this.dir, "entry-" + key); }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const now = this.tail.then(work);
    this.tail = now.catch(() => {});
    return now;
  }

  private async restore() {
    const names = await readdir(this.dir);
    if (names.some(name => name !== "staging" && !/^entry-[a-f0-9]{64}$/.test(name))) throw unavailable();
    // Only our private namespace is disposable. The inherited lock rules out
    // an earlier renderer still writing this staging directory.
    await rm(path.join(this.dir, "staging"), { recursive: true, force: true });
    for (const name of names.filter(n => n !== "staging")) {
      const key = name.slice(6), folder = this.folder(key);
      try {
        if (!(await lstat(folder)).isDirectory()) throw unavailable();
        const receipt = path.join(folder, "record.json");
        const st = await lstat(receipt);
        if (!st.isFile() || st.size > 4096) throw unavailable();
        const meta: Metadata = JSON.parse(await readFile(receipt, "utf8"));
        if (!validReceipt(meta, key) || !Number.isSafeInteger(meta.retainUntilMs) || meta.retainUntilMs <= Date.now()) throw unavailable();
        // A crashed metadata update only ever *shortens* a retention deadline.
        // Drop the entry if that transaction was interrupted.
        if ((await readdir(folder)).sort().join(",") !== "audio.wav,record.json") throw unavailable();
        const identity = await verifyWave(path.join(folder, "audio.wav"), meta);
        this.entries.set(key, { meta, identity, readers: new Set(), retention: new AbortController(), protectUntil: 0, lastUsed: st.mtimeMs });
      } catch { await rm(folder, { recursive: true, force: true }); }
    }
    await this.makeRoom(0);
    this.scheduleExpiry();
  }

  private async drop(key: string) {
    const entry = this.entries.get(key);
    if (!entry || entry.readers.size) return;
    await rm(this.folder(key), { recursive: true, force: true });
    this.entries.delete(key);
  }

  private async makeRoom(reserve: number) {
    const disk = await statfs(this.dir, { bigint: true });
    let free = Number(disk.bavail * disk.bsize);
    let used = [...this.entries.values()].reduce((n, e) => n + e.meta.bytes + OVERHEAD, 0);
    if (reserve > this.limit) throw new StorageLimit();
    const idle = [...this.entries].filter(([, e]) => !e.readers.size && e.protectUntil <= Date.now()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const fits = () => used + reserve <= this.limit && free >= this.minFree + reserve && this.entries.size + Number(reserve > 0) <= MAX_ENTRIES;
    for (const [key, e] of idle) {
      if (fits()) break;
      await this.drop(key);
      used -= e.meta.bytes + OVERHEAD;
      const space = await statfs(this.dir, { bigint: true });
      free = Number(space.bavail * space.bsize);
    }
    if (!fits()) throw new StorageLimit();
  }

  private scheduleExpiry() {
    clearTimeout(this.timer);
    const now = Date.now();
    const deadlines = [...this.entries.values()].map(e => e.meta.retainUntilMs);
    for (const j of this.jobs.values()) if (!j.cancel.signal.aborted) deadlines.push(Math.min(j.deadline, j.master.retainUntilMs));
    if (!deadlines.length) return;
    this.timer = setTimeout(() => {
      void this.serial(async () => {
        for (const [key, e] of this.entries) {
          if (e.meta.retainUntilMs > Date.now()) continue;
          e.retention.abort();
          await Promise.all([...e.readers].map(close => close()));
          await this.drop(key);
        }
        for (const job of this.jobs.values()) if (Math.min(job.deadline, job.master.retainUntilMs) <= Date.now()) job.cancel.abort();
        this.scheduleExpiry();
      }).catch(() => { this.timer = setTimeout(() => this.scheduleExpiry(), 1000); this.timer.unref(); });
    }, Math.max(1, Math.min(0x7fffffff, Math.min(...deadlines) - now)));
    this.timer.unref();
  }

  private async restrict(key: string, entry: Entry, m: MiningMaster) {
    if (entry.meta.frames !== m.frames) throw unavailable();
    if (entry.meta.retainUntilMs > m.retainUntilMs) {
      entry.meta.retainUntilMs = m.retainUntilMs;
      const folder = this.folder(key);
      await writeFile(path.join(folder, "shorter.json"), JSON.stringify(entry.meta), { mode: 0o600 });
      await rename(path.join(folder, "shorter.json"), path.join(folder, "record.json"));
      this.scheduleExpiry();
    }
    if (entry.meta.retainUntilMs <= Date.now()) throw unavailable();
    const now = Date.now();
    // Cover gaps between byte-range requests during ordinary playback. A pause
    // longer than the recording plus grace can end this best-effort pin.
    entry.protectUntil = Math.min(entry.meta.retainUntilMs, now + Math.ceil(entry.meta.frames / 48) + 15_000);
    if (now - entry.lastUsed >= 1000) {
      const stamp = new Date(now);
      await utimes(path.join(this.folder(key), "record.json"), stamp, stamp);
    }
    entry.lastUsed = now;
  }

  prepare(master: MiningMaster, eq: boolean, check: () => Promise<boolean>): Promise<Selection> {
    return this.serial(async (): Promise<Selection> => {
      if (!validMaster(master)) throw unavailable();
      const key = cacheKey(master.sourceSha256, eq);
      const entry = this.entries.get(key);
      if (entry) {
        await this.restrict(key, entry, master);
        return { status: "ready", sha256: entry.meta.sha256 };
      }
      const job = this.jobs.get(key);
      if (job) {
        if (job.master.frames !== master.frames) throw unavailable();
        job.master.retainUntilMs = Math.min(master.retainUntilMs, job.master.retainUntilMs);
        this.scheduleExpiry();
        return { status: "pending" };
      }
      const failed = this.failures.get(key);
      if (failed && failed.until > Date.now()) return { status: failed.status };
      if (this.jobs.size >= MAX_JOBS) return { status: "busy" };
      if (this.reservation(master.frames) > this.limit) return { status: "storage" };
      this.jobs.set(key, { master: { ...master }, eq, check, deadline: Date.now() + JOB_MS, cancel: new AbortController() });
      this.scheduleExpiry();
      void this.pump().catch(() => {
        // Quarantine reservations when storage cleanup itself fails. The next
        // fresh request retries cleanup under the exclusive directory lock.
        for (const [id, waiting] of this.jobs) {
          waiting.cancel.abort();
          this.failures.set(id, { until: Date.now() + 10_000, status: "unavailable" });
        }
        this.jobs.clear();
        this.scheduleExpiry();
      });
      return { status: "pending" };
    });
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const [key, job] of this.jobs) {
        const stage = path.join(this.dir, "staging"), wave = path.join(stage, "audio.wav");
        try {
          const eligible = async () => {
            if (!await job.check() || job.cancel.signal.aborted || Math.min(job.deadline, job.master.retainUntilMs) <= Date.now()) throw unavailable();
          };
          await eligible();
          await this.serial(() => this.makeRoom(this.reservation(job.master.frames)));
          await mkdir(stage, { mode: 0o700 });
          const receipt = await this.run(job.master, job.eq, wave, this.lock.fd, job.cancel.signal);
          if (!validReceipt(receipt, key) || receipt.frames !== job.master.frames) throw unavailable();
          const identity = await verifyWave(wave, receipt);
          await this.serial(async () => {
            await eligible();
            const space = await statfs(this.dir, { bigint: true });
            if (space.bavail * space.bsize < BigInt(this.minFree + OVERHEAD)) throw new StorageLimit();
            const { frames, bytes, eq, sourceSha256, sha256, version } = receipt;
            const meta = { frames, bytes, eq, sourceSha256, sha256, version, retainUntilMs: job.master.retainUntilMs };
            await writeFile(path.join(stage, "record.json"), JSON.stringify(meta), { flag: "wx", mode: 0o600 });
            if (Date.now() >= meta.retainUntilMs) throw unavailable();
            await rename(stage, this.folder(key));
            // A pending listener needs a polling interval to see the ready file.
            const now = Date.now();
            this.entries.set(key, { meta, identity, readers: new Set(), retention: new AbortController(),
              protectUntil: Math.min(meta.retainUntilMs, now + 15_000), lastUsed: now });
          });
        } catch (error) {
          if (this.failures.size >= MAX_ENTRIES) this.failures.delete(this.failures.keys().next().value!);
          const status = Date.now() >= job.deadline ? "timeout"
            : error instanceof StorageLimit || (error as NodeJS.ErrnoException)?.code === "ENOSPC" ? "storage" : "unavailable";
          this.failures.set(key, { until: Date.now() + 10_000, status });
        } finally {
          this.jobs.delete(key);
          await rm(stage, { recursive: true, force: true });
          this.scheduleExpiry();
        }
      }
    } finally { this.pumping = false; }
  }

  acquire(master: MiningMaster, eq: boolean, hash: string) {
    return this.serial(async () => {
      if (!validMaster(master)) throw unavailable();
      const key = cacheKey(master.sourceSha256, eq);
      const entry = this.entries.get(key);
      if (!entry || entry.meta.sha256 !== hash) throw unavailable();
      await this.restrict(key, entry, master);
      const file = await open(path.join(this.folder(key), "audio.wav"), FILE_FLAGS);
      try {
        if (await fileIdentity(file, entry.meta.bytes) !== entry.identity) throw unavailable();
      } catch (error) { await file.close(); throw error; }
      let closing: Promise<void> | undefined;
      const close = () => {
        closing ??= file.close().finally(() => entry.readers.delete(close));
        return closing;
      };
      entry.readers.add(close);
      return { file, size: entry.meta.bytes, sha256: entry.meta.sha256, retentionSignal: entry.retention.signal,
        retentionDeadline: () => entry.meta.retainUntilMs, release: async () => {
          await close();
          await this.serial(async () => {
            if (this.entries.get(key) === entry && entry.meta.retainUntilMs <= Date.now()) await this.drop(key);
            this.scheduleExpiry();
          });
        }
      };
    });
  }

  // Quiescent shutdown, including isolated test instances.
  async close() {
    for (const job of this.jobs.values()) job.cancel.abort();
    while (this.pumping) await new Promise(r => setTimeout(r, 20));
    await this.tail;
    if ([...this.entries.values()].some(e => e.readers.size)) throw new Error("Active Mining readers");
    clearTimeout(this.timer);
    await this.lock.close();
  }
}

// Next may compile each route as a separate server bundle in one process.
const shared = globalThis as typeof globalThis & { __miningJobCache?: { root: string; cache: Promise<MiningJobCache> } };
function cache() {
  const root = process.env.MINING_RENDER_CACHE_DIR;
  if (!root || !path.isAbsolute(root)) throw unavailable();
  if (!shared.__miningJobCache) {
    const ready = MiningJobCache.start(root, Number(process.env.MINING_RENDER_CACHE_BYTES ?? 256 * 1024 ** 2),
      Number(process.env.MINING_RENDER_MIN_FREE_BYTES ?? 2 * 1024 ** 3));
    shared.__miningJobCache = { root, cache: ready };
    void ready.catch(() => { if (shared.__miningJobCache?.cache === ready) delete shared.__miningJobCache; });
  }
  if (shared.__miningJobCache.root !== root) throw unavailable();
  return shared.__miningJobCache.cache;
}

// Called by the Node server startup hook. A rolling replacement retries when
// the old API/renderer releases flock; serving other qualities stays independent.
export async function restoreMiningCache() {
  try { await cache(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "CACHE_IN_USE") {
      const retry = setTimeout(() => { void restoreMiningCache(); }, 5000);
      retry.unref();
    }
  }
}

export async function prepareMining(master: MiningMaster, eq: boolean, check: () => Promise<boolean>): Promise<Selection> {
  try { return await (await cache()).prepare(master, eq, check); } catch { return { status: "unavailable" }; }
}

export async function openPreparedMining(master: MiningMaster, eq: boolean, expectedSha: string) {
  return (await cache()).acquire(master, eq, expectedSha);
}
