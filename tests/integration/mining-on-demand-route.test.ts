// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as resolveSource } from "@/app/api/music/track/[id]/mining/route";
import { GET as readMedia, HEAD as headMedia } from "@/app/api/music/track/[id]/mining/[asset]/route";

const jobs = vi.hoisted(() => ({ prepareMining: vi.fn(), openPreparedMining: vi.fn() }));
vi.mock("@/src/lib/music/mining-jobs", () => jobs);

const fullPlayback = vi.hoisted(() => vi.fn());
vi.mock("@/src/lib/music/service", () => ({ hasFullMiningPlayback: fullPlayback }));

const trackId = "201";
const frames = 16001;
const sampleRate = 48000;
const accountOrigin = "http://account.example.test";
const cookie = "session=synthetic-test-session";
const session = { cookie };
const scope = "/api/music/track/" + trackId + "/mining";

function syntheticWave(bits: 16 | 24) {
  const frameBytes = bits / 8 * 2;
  const bytes = Buffer.alloc(44 + frameBytes * frames);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * frameBytes, 28);
  bytes.writeUInt16LE(frameBytes, 32);
  bytes.writeUInt16LE(bits, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 44; i < bytes.length; i++) bytes[i] = i % 127;
  return bytes;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sourceWav = syntheticWave(16);
const outputWav = syntheticWave(24);
const sourceSha256 = digest(sourceWav);
const outputSha256 = digest(outputWav);
const filename = "0-" + outputSha256 + ".wav";
const network = vi.fn<typeof fetch>();
let masterDir: string;
let legacyDir: string;
let sessionEnabled = true;

function cacheLease(deadline = Date.now() + 900_000, controller = new AbortController()) {
  return { retentionSignal: controller.signal, retentionDeadline: () => deadline };
}

function grant(overrides: Record<string, unknown> = {}) {
  return {
    version: 1, trackId, sourceSha256, frames, rights: "synthetic", licenseRef: "fixture",
    audience: "public", permissions: { render: true, deliver: true, cacheSeconds: 900 },
    validUntil: new Date(Date.now() + 3600000).toISOString(), ...overrides
  };
}

const grantPath = () => path.join(masterDir, trackId + ".json");
const writeGrant = (overrides?: Record<string, unknown>) => writeFile(grantPath(), JSON.stringify(grant(overrides)));

function descriptor(headers?: HeadersInit, eq = "0", id = trackId) {
  const request = new Request("http://app.example.test/api/music/track/" + id + "/mining?eq=" + eq, { headers });
  return resolveSource(request, { params: Promise.resolve({ id }) });
}

function audio(method: "HEAD" | "GET", headers?: HeadersInit, name = filename, id = trackId) {
  const request = new Request("http://app.example.test/api/music/track/" + id + "/mining/" + name, { method, headers });
  return (method === "HEAD" ? headMedia : readMedia)(request, { params: Promise.resolve({ id, asset: name }) });
}

beforeEach(async () => {
  fullPlayback.mockReset().mockResolvedValue(true);
  masterDir = await mkdtemp(path.join(tmpdir(), "mining-route-master-"));
  legacyDir = await mkdtemp(path.join(tmpdir(), "mining-route-legacy-"));
  vi.stubEnv("MINING_MASTER_DIR", masterDir);
  vi.stubEnv("MINING_RENDER_DIR", legacyDir);
  vi.stubEnv("ACCOUNT_SERVICE_BASE_URL", accountOrigin);
  jobs.prepareMining.mockReset().mockResolvedValue({ status: "ready", sha256: outputSha256 });
  jobs.openPreparedMining.mockReset().mockImplementation(async (master, eq, expected) => {
    if (master.sourceSha256 !== sourceSha256 || eq || expected !== outputSha256) throw new Error("Cache miss");
    const file = await open(path.join(legacyDir, outputSha256 + ".wav"));
    return { file, size: outputWav.length, sha256: outputSha256, ...cacheLease(), release: () => file.close() };
  });

  sessionEnabled = true;
  network.mockReset().mockImplementation(async (url, init) => {
    const allowed = String(url) === accountOrigin + "/api/account/auth/session" &&
      (init?.method ?? "GET") === "GET" && new Headers(init?.headers).get("cookie") === cookie;
    if (!allowed) throw new Error("Unexpected network request");
    return Response.json({ code: 0, data: { playbackAuthorization: { enabled: sessionEnabled } } });
  });
  vi.stubGlobal("fetch", network);

  // A valid public pre-rendered grant coexists here so fallback would be observable.
  const legacy = {
    trackId, frames, eq: false, sha256: outputSha256, sourceSha256,
    version: "mining-b-48k-v1", rights: "synthetic", audience: "public"
  };
  await Promise.all([
    writeFile(path.join(masterDir, sourceSha256 + ".wav"), sourceWav), writeGrant(),
    writeFile(path.join(legacyDir, outputSha256 + ".wav"), outputWav),
    writeFile(path.join(legacyDir, trackId + "-0.json"), JSON.stringify(legacy))
  ]);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all([masterDir, legacyDir].map(dir => rm(dir, { recursive: true, force: true })));
});

it("starts a cold render only from the descriptor, then returns exact timing and a content-bound ordinary audio URL", async () => {
  jobs.prepareMining.mockResolvedValueOnce({ status: "pending" });
  const cold = await descriptor();
  expect(cold.status).toBe(202);
  expect(Number(cold.headers.get("Retry-After"))).toBeGreaterThan(0);
  const coldState = (await cold.json()).data;
  expect(coldState.state).toBe("preparing");
  expect(coldState.url).toBeUndefined();
  const ready = await descriptor();
  expect(ready.status).toBe(200);
  expect((await ready.json()).data).toMatchObject({
    trackId, eq: false, preview: false, audience: "public", frames, sampleRate,
    durationMs: frames * 1000 / sampleRate, url: scope + "/" + filename
  });
  expect(jobs.prepareMining).toHaveBeenCalledWith(expect.objectContaining({
    path: path.join(masterDir, sourceSha256 + ".wav"), sourceSha256, frames
  }), false, expect.any(Function));
  const head = await audio("HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(outputWav.length));
  expect(head.body).toBeNull();
  const range = await audio("GET", { range: "bytes=14-45" });
  expect(range.status).toBe(206);
  expect(Buffer.from(await range.arrayBuffer())).toEqual(outputWav.subarray(14, 46));
  expect((await audio("GET", {}, "0-" + "e".repeat(64) + ".wav")).status).toBe(404);
  expect((await audio("GET", {}, "1-" + outputSha256 + ".wav")).status).toBe(404);
  expect((await audio("HEAD", {}, filename, "202")).status).toBe(404);
  expect(jobs.prepareMining).toHaveBeenCalledTimes(2);
  expect(network).not.toHaveBeenCalled();
});

it("checks the current scoped listener separately on every resolve, HEAD, and Range, without refreshing credentials", async () => {
  await writeGrant({ audience: "playback-authorized", rights: "licensed" });
  const authenticated = { ...session, authorization: "Bearer synthetic-must-not-forward", "x-user-id": "fixture" };
  const ready = await descriptor(authenticated);
  expect(ready.status).toBe(200);
  const payload = await ready.json();
  expect(payload.data.audience).toBe("playback-authorized");
  expect(payload.data.url).toBe(scope + "/" + filename);
  expect((await audio("HEAD", authenticated)).status).toBe(200);
  const range = await audio("GET", { ...authenticated, range: "bytes=0-0" });
  expect(range.status).toBe(206);
  expect(range.headers.get("cache-control")).toContain("no-store");
  await range.arrayBuffer();
  sessionEnabled = false;
  expect((await descriptor(authenticated)).status).toBeGreaterThanOrEqual(400);
  expect((await audio("HEAD", authenticated)).status).toBe(404);
  expect((await audio("GET", { ...authenticated, range: "bytes=-1" })).status).toBe(404);
  expect(jobs.prepareMining).toHaveBeenCalledTimes(1);
  expect(network).toHaveBeenCalledTimes(6);
  for (const [url, init] of network.mock.calls) {
    expect(String(url)).toBe(accountOrigin + "/api/account/auth/session");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.cache).toBe("no-store");
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe(cookie);
    expect(headers.has("authorization") || headers.has("x-user-id")).toBe(false);
  }
  // A detached grant recheck receives no credential and must work without consulting session state.
  const [master, , recheck] = jobs.prepareMining.mock.calls[0];
  expect(Object.keys(master).sort()).toEqual(["frames", "path", "retainUntilMs", "sourceSha256"]);
  expect(master.retainUntilMs).toBeGreaterThan(Date.now());
  expect(master.retainUntilMs).toBeLessThanOrEqual(Date.now() + 900_000);
  expect(await recheck()).toBe(true);
  await unlink(grantPath());
  expect(await recheck()).toBe(false);
  expect(network).toHaveBeenCalledTimes(6);
});

it("rejects a VIP whose song becomes preview-only before a suffix range", async () => {
  await writeGrant({ audience: "playback-authorized", rights: "licensed" });
  expect((await descriptor(session)).status).toBe(200);
  fullPlayback.mockResolvedValue(false);
  expect((await audio("GET", { ...session, range: "bytes=-1024" })).status).toBe(404);
  expect((await audio("HEAD", session)).status).toBe(404);
  expect((await descriptor(session)).status).toBe(503);
  expect(jobs.openPreparedMining).not.toHaveBeenCalled();
});

it("rejects unsigned identity claims, invalid sessions, and session service errors before touching the job or asset", async () => {
  await writeGrant({ rights: "licensed", audience: "playback-authorized" });
  for (const headers of [{}, { authorization: "Bearer forged", "x-playback-authorized": "true" }] as HeadersInit[]) {
    expect((await descriptor(headers)).status).toBeGreaterThanOrEqual(400);
    expect((await audio("HEAD", headers)).status).toBe(404);
  }
  expect(network).not.toHaveBeenCalled();
  const entitlementResponse = (value: object) => Response.json({ code: 0, data: { playbackAuthorization: value } });
  for (const response of [
    entitlementResponse({ enabled: true, status: "revoked" }),
    entitlementResponse({ enabled: true, status: "active", expiresAt: new Date(Date.now() - 1000).toISOString() }),
    entitlementResponse({ enabled: true, expiresAt: "invalid" }),
    new Response(null, { status: 401 }), Response.json({ code: 37, data: { playbackAuthorization: { enabled: true } } }),
    Response.json({ code: 0, data: { playbackAuthorization: { enabled: "true" } } }), new Response("unavailable")
  ]) {
    network.mockResolvedValueOnce(response);
    expect((await audio("GET", { ...session, range: "bytes=0-0" })).status).toBe(404);
  }
  expect(jobs.openPreparedMining).not.toHaveBeenCalled();
  expect(jobs.prepareMining).not.toHaveBeenCalled();
});

it.each(["grant", "session"])("stops an open audio response at the %s deadline", async (shorter) => {
  const start = Date.now();
  const deadline = start + 5000;
  const later = start + 60_000;
  const grantEnd = shorter === "grant" ? deadline : later;
  const sessionEnd = shorter === "session" ? deadline : later;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    await writeGrant({ audience: "playback-authorized", validUntil: new Date(grantEnd).toISOString() });
    network.mockResolvedValueOnce(Response.json({ code: 0, data: { playbackAuthorization: {
      enabled: true, status: "active", expiresAt: new Date(sessionEnd).toISOString()
    } } }));
    const response = await audio("GET", session);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toHaveLength(64 * 1024);
    clock.mockReturnValue(deadline);
    await expect(reader.read()).rejects.toThrow();
    expect(network).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("refuses missing, expired, mismatched and unsupported grants even when the legacy public catalog has the recording", async () => {
  const blocked = async () => {
    expect((await descriptor(session)).status).toBeGreaterThanOrEqual(400);
    expect((await audio("HEAD", session)).status).toBe(404);
    expect((await audio("GET", { ...session, range: "bytes=0-0" })).status).toBe(404);
  };
  await unlink(grantPath());
  await blocked();
  for (const patch of [
    { audience: { accountId: "fixture" } }, { audience: "named-account" },
    { audience: "playback-authorized", accounts: ["fixture"] }, { permittedTerritories: ["XX"] },
    { rights: "unknown" }, { licenseRef: "" },
    { trackId: "202" }, { sourceSha256: "d".repeat(64) },
    { validUntil: new Date(Date.now() - 1000).toISOString() },
    { permissions: { render: false, deliver: true, cacheSeconds: 900 } },
    { permissions: { render: true, deliver: false, cacheSeconds: 900 } },
    { permissions: { render: true, deliver: true, cacheSeconds: 0 } }
  ]) {
    await writeGrant(patch);
    await blocked();
  }
  expect(network).not.toHaveBeenCalled();
  expect(jobs.openPreparedMining).not.toHaveBeenCalled();
  expect(jobs.prepareMining).not.toHaveBeenCalled();
});

it("rechecks the grant after an asynchronous job lookup or cache open and releases a denied media handle", async () => {
  jobs.prepareMining.mockImplementationOnce(async () => {
    await writeGrant({ audience: "playback-authorized" });
    return { status: "ready", sha256: outputSha256 };
  });
  expect((await descriptor()).status).toBeGreaterThanOrEqual(400);
  await writeGrant();
  const file = await open(path.join(legacyDir, outputSha256 + ".wav"));
  const release = vi.fn(() => file.close());
  try {
    jobs.openPreparedMining.mockImplementationOnce(async () => {
      await unlink(grantPath());
      return { file, size: outputWav.length, sha256: outputSha256, ...cacheLease(), release };
    });
    const denied = await audio("GET", { range: "bytes=0-0" });
    expect(denied.status).toBe(404);
    expect(denied.body).toBeNull();
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await file.close();
  }
  expect(network).not.toHaveBeenCalled();
});

it("returns unavailable on exhausted or failed on-demand jobs even with a published legacy asset", async () => {
  for (const status of ["busy", "storage", "timeout", "unavailable"]) {
    jobs.prepareMining.mockResolvedValueOnce({ status });
    const response = await descriptor();
    expect(response.status).toBe(503);
    expect((await response.json()).data?.url).toBeUndefined();
  }
  const eq = await descriptor(undefined, "1");
  expect(eq.status).toBe(200);
  expect((await eq.json()).data).toMatchObject({ eq: true, url: scope + "/1-" + outputSha256 + ".wav" });
  expect(jobs.prepareMining).toHaveBeenLastCalledWith(expect.objectContaining({ sourceSha256 }), true, expect.any(Function));
  expect(jobs.openPreparedMining).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it.each(["cached deadline", "shortened lease"])("releases an unread response at the %s independent of pulls", async (condition) => {
  const file = await open(path.join(legacyDir, outputSha256 + ".wav"));
  const release = vi.fn(() => file.close());
  const lease = new AbortController();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    // The master still allows another 900 seconds of caching on a cold miss.
    // This existing entry expires earlier, or another grant shortens it after open.
    jobs.openPreparedMining.mockResolvedValueOnce({
      file, size: outputWav.length, sha256: outputSha256, release, ...cacheLease(Date.now() + 2000, lease)
    });
    const response = await audio("GET");
    expect(response.status).toBe(200);
    if (condition === "shortened lease") {
      lease.abort();
    } else {
      await vi.advanceTimersByTimeAsync(1999);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(release).toHaveBeenCalledOnce();
    await expect(response.arrayBuffer()).rejects.toThrow();
  } finally {
    vi.useRealTimers();
    await file.close();
  }
});
