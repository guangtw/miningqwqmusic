// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiningJobCache, type MiningMaster } from "@/src/lib/music/mining-jobs";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const ok = async () => true;
function master(id: number): MiningMaster {
  return { path: "/private/master-" + id + ".wav", frames: 240, sourceSha256: sha(String(id)), retainUntilMs: Date.now() + 600_000 };
}

async function synthetic(master: MiningMaster, eq: boolean, output: string) {
  const wav = Buffer.alloc(44 + 6 * master.frames, eq ? 1 : 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(288000, 28);
  wav.writeUInt16LE(6, 32); wav.writeUInt16LE(24, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  await writeFile(output, wav);
  return { version: "mining-b-48k-v1", eq, sourceSha256: master.sourceSha256, frames: master.frames, bytes: wav.length, sha256: sha(wav) };
}

let root: string, cache: MiningJobCache | undefined;
const namespace = () => path.join(root, "mining-jobs-v1");
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "mining-cache-test-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await cache?.close(); cache = undefined;
  await rm(root, { recursive: true, force: true });
});
async function ready(m: MiningMaster, eq = false) {
  const started = await cache!.prepare(m, eq, ok);
  expect(["pending", "ready"]).toContain(started.status);
  let sha256 = "";
  await vi.waitFor(async () => {
    const value = await cache!.prepare(m, eq, ok);
    expect(value.status).toBe("ready");
    if (value.status === "ready") sha256 = value.sha256;
  });
  return sha256;
}

describe.skipIf(process.platform !== "linux")("on-demand Mining workers", () => {
  it("coalesces by source/version/EQ, bounds the queue and never starts work from a media lookup", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const run = vi.fn(async (m: MiningMaster, eq: boolean, output: string, _owner: number, signal: AbortSignal) => {
      const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
      await Promise.race([gate, aborted]); return synthetic(m, eq, output);
    });
    cache = await MiningJobCache.start(root, 1 << 20, 0, run);
    const first = master(1);
    await expect(cache.acquire(first, false, "0".repeat(64))).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(0);
    const results = await Promise.all(Array.from({ length: 8 }, () => cache!.prepare(first, false, ok)));
    expect(results.every(r => r.status === "pending")).toBe(true);
    expect(await cache.prepare(first, true, ok)).toEqual({ status: "pending" });
    expect(await cache.prepare(master(2), false, ok)).toEqual({ status: "pending" });
    expect(await cache.prepare(master(3), false, ok)).toEqual({ status: "pending" });
    expect(await cache.prepare(master(4), false, ok)).toEqual({ status: "busy" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    release();
    const key = await ready(first);
    await ready(first, true); await ready(master(3));
    expect(run).toHaveBeenCalledTimes(4);
    const asset = await cache.acquire(first, false, key); expect(asset.size).toBe(1484); await asset.release();
  });

  it("retains a live read, evicts the least recently used idle item and respects disk headroom before spawning", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const run = vi.fn(synthetic);
    const bytesPerEntry = 44 + 240 * 6 + 32768;
    cache = await MiningJobCache.start(root, 2 * bytesPerEntry, 0, run);
    const first = master(1), second = master(2);
    const hash = await ready(first);
    const lease = await cache.acquire(first, false, hash);
    const secondHash = await ready(second);
    // Both recent selections get time to make another Range request.
    expect(await cache.prepare(master(3), false, ok)).toEqual({ status: "pending" });
    await vi.waitFor(async () => expect(await cache!.prepare(master(3), false, ok)).toEqual({ status: "unavailable" }));
    clock.mockReturnValue(now + 20_000);
    await ready(master(3));
    await expect(cache.acquire(second, false, secondHash)).rejects.toThrow();
    const h = Buffer.alloc(4); await lease.file.read(h, 0, 4, 0); expect(h.toString()).toBe("RIFF");
    await lease.release();
    await cache.close(); cache = undefined;
    await expect(MiningJobCache.start(root, 1 << 20, 2 ** 50, run)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("recovers after a restart, rejects a second owner, clears staging and discards corrupt files", async () => {
    const run = vi.fn(synthetic);
    cache = await MiningJobCache.start(root, 1 << 20, 0, run);
    const m = master(9), h = await ready(m);
    await expect(MiningJobCache.start(root, 1 << 20, 0, run)).rejects.toThrow();
    await cache.close(); cache = undefined;
    await mkdir(path.join(namespace(), "staging"));
    await writeFile(path.join(namespace(), "staging", "old.partial"), "interrupted");
    cache = await MiningJobCache.start(root, 1 << 20, 0, run);
    expect(await readdir(namespace())).toHaveLength(1);
    const found = await cache.acquire(m, false, h); await found.release();
    expect(run).toHaveBeenCalledTimes(1);
    await cache.close(); cache = undefined;
    const [folder] = await readdir(namespace());
    await writeFile(path.join(namespace(), folder, "audio.wav"), Buffer.alloc(1484));
    cache = await MiningJobCache.start(root, 1 << 20, 0, run);
    await expect(cache.acquire(m, false, h)).rejects.toThrow();
    expect(await readdir(namespace())).toEqual([]);
  });

  it("revalidates before publication; rejects renderer receipts which do not match the actual bytes", async () => {
    const run = vi.fn(synthetic);
    cache = await MiningJobCache.start(root, 1 << 20, 0, run);
    const check = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const m = master(4);
    await cache.prepare(m, false, check);
    await vi.waitFor(async () => expect(await cache!.prepare(m, false, check)).toEqual({ status: "unavailable" }));
    expect(check).toHaveBeenCalledTimes(2);
    expect(await readdir(namespace())).toEqual([]);
    await cache.close(); cache = undefined;
    cache = await MiningJobCache.start(root, 1 << 20, 0, async (...args) => ({ ...await synthetic(args[0], args[1], args[2]), sha256: "0".repeat(64) }));
    await cache.prepare(m, false, ok);
    await vi.waitFor(async () => expect(await cache!.prepare(m, false, ok)).toEqual({ status: "unavailable" }));
    expect(await readdir(namespace())).toEqual([]);
  });

  it("cancels an in-flight worker at grant expiry and removes its partial bytes", async () => {
    let signalSeen = false;
    const blocked = async (_m: MiningMaster, _eq: boolean, file: string, _owner: number, signal: AbortSignal): Promise<never> => {
      await writeFile(file, "partial");
      return new Promise((_, reject) => {
        const stop = () => { signalSeen = true; reject(new Error("cancelled")); };
        if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
      });
    };
    cache = await MiningJobCache.start(root, 1 << 20, 0, blocked);
    const m = { ...master(7), retainUntilMs: Date.now() + 165 };
    expect(await cache.prepare(m, false, ok)).toEqual({ status: "pending" });
    await vi.waitFor(async () => {
      expect(signalSeen).toBe(true);
      expect(await readdir(namespace())).toEqual([]);
    });
  });

  it("honors a shortened shared-source retention deadline even without new requests", async () => {
    cache = await MiningJobCache.start(root, 1 << 20, 0, synthetic);
    const m = master(8);
    const hash = await ready(m);
    // No pull and no voluntary release: the oldest existing lease must stop
    // when a second grant restricts this same source.
    const lease = await cache.acquire(m, false, hash);
    const shorter = { ...m, retainUntilMs: Date.now() + 100 };
    await cache.prepare(shorter, false, ok);
    expect(lease.retentionDeadline()).toBe(shorter.retainUntilMs);
    await vi.waitFor(async () => expect(await readdir(namespace())).toEqual([]));
    expect(lease.retentionSignal.aborted).toBe(true);
    await expect(lease.file.stat()).rejects.toThrow();
    await lease.release(); // late subscriber cleanup is idempotent
    await expect(cache.acquire(m, false, hash)).rejects.toThrow();
  });
});
