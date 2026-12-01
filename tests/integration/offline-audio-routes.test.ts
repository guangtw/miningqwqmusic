import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as download } from "@/app/api/music/track/[id]/download-url/route";
import { GET as play } from "@/app/api/music/track/[id]/play-url/route";

const md5 = "0123456789abcdef0123456789abcdef";
const cdn = "https://m801.music.126.net/synthetic.mp3";
const durationMs = 180_000;
const size = 7_200_000;
let nextId = 9000;
let id: string;

beforeEach(() => {
  id = String(nextId++);
  vi.stubEnv("ACCOUNT_SERVICE_BASE_URL", "http://account.example.test");
  vi.stubEnv("MUSIC_SOURCE_BASE_URL", "https://music.example.test");
  vi.stubEnv("MUSIC_SOURCE_MOCK_ENABLED", "false");
  vi.stubEnv("MUSIC_SOURCE_EGRESS_MANAGED", "1");
  vi.stubEnv("MUSIC_SOURCE_RETRY_TIMES", "0");
});

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function upstream(options: {
  fee?: number;
  source?: Record<string, unknown>;
  probeBytes?: number;
  permitted?: boolean;
} = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const data = { id, url: cdn, type: "mp3", level: "exhigh", size, time: durationMs, md5, ...options.source };
    if (init?.method === "HEAD") return new Response(null, { headers: {
      "content-length": String(options.probeBytes ?? size), "content-type": "audio/mpeg"
    } });
    if (url.pathname === "/api/account/auth/me") return Response.json({
      code: 0, data: { playbackAuthorization: { enabled: options.permitted === true, version: 3 } }
    });
    if (url.pathname === "/song/detail") return Response.json({ songs: [
      { id, fee: options.fee ?? 0, dt: durationMs, h: { size, br: 320000 } }
    ] });
    if (url.pathname === "/song/download/url/v1") return Response.json({ code: 200, data });
    if (url.pathname === "/song/url/v1" || url.pathname === "/song/url/match") return Response.json({ code: 200, data: [data] });
    throw new Error("Unexpected synthetic endpoint " + url.pathname);
  });
}

function call(route: typeof play | typeof download, query: string, authenticated = false): Promise<Response> {
  const endpoint = route === play ? "play-url" : "download-url";
  const request = new Request("http://localhost/api/music/track/" + id + "/" + endpoint + "?" + query, {
    headers: authenticated ? { authorization: "Bearer synthetic" } : {}
  });
  return route(request, { params: Promise.resolve({ id }) });
}

it.each(["v1", "android", "harmonyos", "windows"])("provides verified actual quality through both %s routes", async flag => {
  const calls = upstream();
  const expected = { url: cdn, bytes: size, md5, level: "exhigh", mime: "audio/mpeg", durationMs };
  for (const route of [play, download]) {
    const response = await call(route, "level=lossless&offline=" + flag);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { data } = await response.json();
    expect(data.offline).toEqual(expected);
    expect(data.level).toBe("exhigh");
  }
  expect(calls.mock.calls.some(([url]) => String(url).includes("/song/url/match"))).toBe(false);
});

it("leaves the normal web download and playback responses free of offline metadata", async () => {
  const calls = upstream({ fee: 4 });
  const webDownload = await (await call(download, "level=lossless")).json();
  expect(calls).toHaveBeenCalledTimes(1);
  expect(webDownload.data).toEqual({ trackId: id, url: cdn, level: "exhigh", size, format: "mp3" });
  const webPlay = await (await call(play, "level=lossless")).json();
  expect(webPlay.data).toMatchObject({ url: cdn, level: "exhigh", access: "paid" });
  expect(JSON.stringify(webPlay.data)).not.toContain(md5);
  expect(webPlay.data.offline).toBeUndefined();
});

it.each([
  { fee: 1 }, { fee: 4 }, { fee: 8 }, { fee: 99 }, { source: { freeTrialInfo: { end: 12 } } },
  { source: { time: 30_000 } }, { source: { url: "https://cdn.example.test/file.mp3" } },
  { source: { url: "https://m1.music.126.net.example.test/file.mp3" } },
  { source: { url: "https://user@m1.music.126.net/file.mp3" } },
  { source: { url: "https://m1.music.126.net:8443/file.mp3" } },
  { source: { url: "https://m1.music.126.net/file.mp3#fragment" } },
  { source: { id: undefined } }, { source: { md5: undefined } }, { source: { level: undefined } },
  { source: { type: "ncm" } }, { source: { size: 300 * 1024 * 1024 } }
])("rejects ineligible sources for persistence (%o)", async options => {
  upstream(options);
  const playback = await (await call(play, "level=lossless&offline=v1")).json();
  expect(playback.data.offline).toBeUndefined();
  const offline = await call(download, "level=lossless&offline=v1");
  expect(offline.status).toBe(404);
  expect((await offline.json()).code).toBe(3011);
});

it("requires the final probe size to agree for playback cache", async () => {
  upstream({ probeBytes: size - 1 });
  const playback = await (await call(play, "level=lossless&offline=v1")).json();
  expect(playback.data.url).toBe(cdn);
  expect(playback.data.offline).toBeUndefined();
});

it("rechecks fee when the same song changes from free to paid", async () => {
  const options = { fee: 0 };
  upstream(options);
  expect((await (await call(download, "level=lossless&offline=v1")).json()).data.offline).toBeDefined();
  options.fee = 4;
  expect((await call(download, "level=lossless&offline=v1")).status).toBe(404);
});

it("keeps main's catalog-confirmed edition for authorized matching and rechecks a guest account", async () => {
  const calls = upstream({ permitted: true, source: { level: "hires" } });
  const member = await (await call(play, "level=hires&offline=v1&unblockMode=force_on", true)).json();
  expect(member.data).toMatchObject({ resolvedVia: "unblock", level: "exhigh", requestedLevel: "hires",
    authorizationScope: "authorized", offline: { level: "exhigh" } });
  const guest = await (await call(play, "level=hires&offline=v1&unblockMode=force_on")).json();
  expect(guest.data).toMatchObject({ resolvedVia: "primary", authorizationScope: "guest" });
  expect(calls.mock.calls.filter(([url]) => String(url).includes("/song/url/match")).length).toBe(1);
});

it("does not silently fall back to a preview on a native member's full-source request", async () => {
  upstream({ permitted: true, fee: 1, source: { time: 30000 } });
  const full = await call(play, "level=exhigh&offline=v1&unblockMode=force_on", true);
  expect(full.status).toBe(404);
  expect((await full.json()).code).toBe(3002);
  const stable = await (await call(play, "level=exhigh&offline=v1&unblockMode=force_off", true)).json();
  expect(stable.data.preview).toBe(true);
  expect(stable.data.offline).toBeUndefined();
});

it("rejects unsupported levels and non-track download IDs before contacting upstream", async () => {
  const calls = upstream();
  expect((await call(download, "level=mining&offline=v1")).status).toBe(400);
  id = "not-a-track";
  expect((await call(download, "level=lossless&offline=v1")).status).toBe(400);
  expect(calls).not.toHaveBeenCalled();
});
