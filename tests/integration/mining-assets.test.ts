// @vitest-environment node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as source } from "@/app/api/music/track/[id]/mining/route";
import { GET as media, HEAD } from "@/app/api/music/track/[id]/mining/[asset]/route";

const frames = 16001;
const wav = Buffer.alloc(44 + 6 * frames);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(2, 22);
wav.writeUInt32LE(48000, 24);
wav.writeUInt32LE(288000, 28);
wav.writeUInt16LE(6, 32);
wav.writeUInt16LE(24, 34);
wav.write("data", 36);
wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 44; i < wav.length; i++) wav[i] = (i * 7) & 255;
const sha256 = createHash("sha256").update(wav).digest("hex");
const grant = { trackId: "201", eq: false, rights: "synthetic", audience: "public", version: "mining-b-48k-v1", frames, sha256, sourceSha256: "1".repeat(64) };
const asset = "0-" + sha256 + ".wav";
let dir: string;
const resolve = (id = "201", eq = "0") => source(new Request("http://localhost/api/music/track/" + id + "/mining?eq=" + eq), { params: Promise.resolve({ id }) });
const context = (id = "201", name = asset) => ({ params: Promise.resolve({ id, asset: name }) });
const request = (range?: string, signal?: AbortSignal) => new Request("http://localhost/audio", { headers: range ? { Range: range } : {}, signal });
const descriptor = () => path.join(dir, "201-0.json");
const wavPath = () => path.join(dir, sha256 + ".wav");

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mining-catalog-test-"));
  vi.stubEnv("MINING_RENDER_DIR", dir);
  vi.stubEnv("MINING_MASTER_DIR", "");
  await writeFile(descriptor(), JSON.stringify(grant));
  await writeFile(wavPath(), wav);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("returns exact recording duration and track/profile-bound same-origin immutable URL without provider requests", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  const resolved = await resolve();
  expect(resolved.status).toBe(200);
  expect((await resolved.json()).data).toEqual({
    trackId: "201", eq: false, audience: "public", preview: false, sampleRate: 48000, frames,
    durationMs: frames * 1000 / 48000, renderVersion: grant.version, url: "/api/music/track/201/mining/" + asset
  });
  expect((await resolve("201", "1")).status).toBe(503);
  expect((await media(request(), context("202"))).status).toBe(404);
  expect((await media(request(), context("201", "1-" + sha256 + ".wav"))).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
});

it("validates Range and returns exact requested bytes including zero, suffix and open-ended seeks", async () => {
  for (const [range, first, last] of [
    ["bytes=0-0", 0, 0], ["bytes=44-822", 44, 822], ["bytes=-7", wav.length - 7, wav.length - 1],
    ["bytes=" + (wav.length - 12) + "-", wav.length - 12, wav.length - 1]
  ] as const) {
    const res = await media(request(range), context());
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes " + first + "-" + last + "/" + wav.length);
    expect(res.headers.get("Content-Length")).toBe(String(last - first + 1));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(wav.subarray(first, last + 1));
  }
  for (const range of ["bytes=" + wav.length + "-", "bytes=8-2", "bytes=0-1,3-4", "bytes=-0"]) {
    const res = await media(request(range), context());
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */" + wav.length);
  }
  const full = await media(new Request("http://localhost", { headers: { range: "bytes=0-1", "if-range": '"old"' } }), context());
  expect(full.status).toBe(200);
  expect(Buffer.from(await full.arrayBuffer())).toEqual(wav);
  const head = await HEAD(new Request("http://localhost", { method: "HEAD" }), context());
  expect(head.headers.get("content-length")).toBe(String(wav.length));
  expect(head.headers.get("accept-ranges")).toBe("bytes");
  expect(head.body).toBeNull();
});

it("fails closed on disabled, revoked, unsafe or modified recordings, including direct asset reads", async () => {
  const blocked = async () => {
    expect((await resolve()).status).toBe(503);
    expect((await media(request("bytes=0-10"), context())).status).toBe(404);
  };
  vi.stubEnv("MINING_RENDER_DIR", "");
  await blocked();
  vi.stubEnv("MINING_RENDER_DIR", dir);
  for (const patch of [{ rights: "unblock" }, { audience: "vip" }, { trackId: "202" }, { version: "old" },
    { frames: frames + 1 }, { sha256: "../private" }]) {
    await writeFile(descriptor(), JSON.stringify({ ...grant, ...patch }));
    await blocked();
  }
  await writeFile(descriptor(), JSON.stringify(grant));
  const changed = Buffer.from(wav);
  changed[44] ^= 1;
  await writeFile(wavPath(), changed);
  await blocked();
  await unlink(wavPath());
  await writeFile(path.join(dir, "other.wav"), wav);
  await symlink(path.join(dir, "other.wav"), wavPath());
  await blocked();
  await unlink(descriptor());
  await blocked();
});

it("bounds concurrent streams and releases the slot on cancellation and client abort", async () => {
  const ac = new AbortController();
  const opened = [];
  for (let i = 0; i < 32; i++) opened.push(await media(request(undefined, i === 0 ? ac.signal : undefined), context()));
  try {
    expect(opened.every(r => r.status === 200)).toBe(true);
    expect((await media(request(), context())).status).toBe(503);
    ac.abort();
    expect((await resolve()).status).toBe(200);
  } finally {
    await Promise.allSettled(opened.map(r => r.body?.cancel()));
  }
  expect((await resolve()).status).toBe(200);
});

it("publishes a verified recording once, retaining the existing track/EQ binding on conflicting or invalid imports", async () => {
  const input = path.join(dir, "input.wav");
  const receipt = path.join(dir, "receipt.json");
  await writeFile(input, wav);
  await writeFile(receipt, JSON.stringify({ ...grant, bytes: wav.length }));
  await unlink(wavPath());
  await unlink(descriptor());
  function publish() {
    execFileSync(process.execPath, ["ops/scripts/publish-mining-asset.mjs", "--dir", dir, "--rights", "synthetic",
      "--audience", "public", "--track", "201", "--wav", input, "--receipt", receipt], { stdio: "pipe" });
  }
  publish();
  publish();
  expect(JSON.parse(await readFile(descriptor(), "utf8"))).toEqual(grant);
  await writeFile(receipt, JSON.stringify({ ...grant, eq: true, bytes: wav.length, sourceSha256: "2".repeat(64) }));
  expect(publish).toThrow();
  expect((await resolve("201", "1")).status).toBe(503);
  await writeFile(receipt, JSON.stringify({ ...grant, bytes: wav.length, sha256: "b".repeat(64) }));
  expect(publish).toThrow();
  expect((await resolve()).status).toBe(200);
  await unlink(descriptor());
  expect(publish).toThrow();
  expect((await resolve()).status).toBe(503);
});

it.each([[503, true], [403, false]] as const)("distinguishes temporary session service failure %i from a denied grant", async (status, retryable) => {
  vi.stubEnv("MINING_MASTER_DIR", "");
  vi.stubEnv("MINING_RENDER_DIR", "");
  vi.stubEnv("ACCOUNT_SERVICE_BASE_URL", "https://account.invalid");
  const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status, headers: { "Retry-After": "2" } }));
  try {
    const request = new Request("https://echo.invalid/api/music/track/42/mining?eq=1", { headers: { cookie: "mqm_refresh_token=qa" } });
    const response = await source(request, { params: Promise.resolve({ id: "42" }) });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 3107, retryable });
    expect(response.headers.get("retry-after")).toBe(retryable ? "2" : null);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    upstream.mockRestore();
    vi.unstubAllEnvs();
  }
});
