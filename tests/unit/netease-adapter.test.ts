import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNeteaseLikeAdapterFromEnv, NeteaseLikeAdapter } from "@/src/lib/music/providers/netease-like";
import { MusicRequestCoordinator } from "@/src/lib/music/request-coordinator";
import { runMusicRequest } from "@/src/lib/music/request-context";

function createAdapter(overrides?: Partial<ConstructorParameters<typeof NeteaseLikeAdapter>[0]>) {
  return new NeteaseLikeAdapter({
    baseUrl: "https://music.internal.test",
    apiKey: "abc123",
    timeoutMs: 3000,
    retries: 0,
    requestCoordinator: new MusicRequestCoordinator({ minIntervalMs: 0 }),
    pathSearch: "/search",
    pathTrackDetail: "/song/detail",
    pathPlayUrl: "/song/url/v1",
    pathLyric: "/lyric",
    pathPlaylist: "/playlist/detail",
    ...overrides
  });
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function headResponse(contentLength = 10_000_000, contentType = "audio/mpeg") {
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Length": String(contentLength),
      "Content-Type": contentType
    }
  });
}

function headResponseWithoutLength(contentType = "audio/mpeg") {
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": contentType
    }
  });
}

function trackDetailResponse(trackId = "108485", durationMs = 240000, fee?: number) {
  return jsonResponse({
    songs: [
      {
        id: Number(trackId),
        name: "Test Song",
        fee,
        ar: [{ id: 11, name: "Singer A" }],
        al: { id: 22, name: "Album X" },
        dt: durationMs
      }
    ]
  });
}

function mockPlaySourceFetch(
  responses: Response[],
  options?: {
    trackId?: string;
    trackDurationMs?: number;
    headResponses?: Response[];
    fee?: number;
    spatialLevels?: Array<"jyeffect" | "sky" | "dolby">;
  }
) {
  const trackId = options?.trackId ?? "108485";
  const trackDurationMs = options?.trackDurationMs ?? 240000;
  const responseQueue = [...responses];
  const headQueue = [...(options?.headResponses ?? [headResponse()])];

  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "HEAD") {
      return headQueue.shift() ?? headResponse();
    }
    if (url.includes("/song/detail")) {
      return trackDetailResponse(trackId, trackDurationMs, options?.fee);
    }
    if (url.includes("/song/music/detail")) {
      const fields = { jyeffect: "je", sky: "sk", dolby: "db" };
      const spatial = Object.fromEntries((options?.spatialLevels ?? ["jyeffect", "sky", "dolby"]).map(level => [fields[level], { br: 999000 }]));
      return jsonResponse({ data: { l: { br: 128000 }, m: { br: 192000 }, h: { br: 320000 }, sq: { br: 999000 }, hr: { br: 1999000 }, jm: { br: 1999000 }, ...spatial } });
    }
    const next = responseQueue.shift();
    if (!next) {
      throw new Error(`Unexpected fetch: ${url}`);
    }
    return next;
  });
}

describe("NeteaseLikeAdapter mapping", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("shares the complete same-track resolution, including duration and audio probes", async () => {
    const adapter = createAdapter();
    const fetchMock = mockPlaySourceFetch([jsonResponse({ data: [{ url: "https://cdn.test/full.mp3", time: 240000 }] })]);
    const sources = await Promise.all(Array.from({ length: 10 }, () => adapter.getPlaySource("108485", { unblockMode: "force_off" })));
    expect(sources).toHaveLength(10);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["auto", "force_on"] as const)("Mining tries the backup before retrying a failed provider in %s mode", async unblockMode => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"], retries: 1 });
    const calls = mockPlaySourceFetch([
      ...(unblockMode === "auto" ? [jsonResponse({ data: [] })] : []),
      jsonResponse({}, 500),
      jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/full", time: 240000 }] }),
    ], { fee: 1 });
    const result = await adapter.getPlaySource("108485", { level: "hires", unblockMode, forMining: true });
    expect(result).toMatchObject({ preview: false, resolvedVia: "unblock", access: "vip" });
    expect(calls.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("source")).filter(Boolean))
      .toEqual(["byfuns", "unm"]);
  });

  it("retries a transient Mining failure only if the alternate recording is unusable", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"], retries: 1 });
    const calls = mockPlaySourceFetch([
      jsonResponse({}, 500), jsonResponse({ data: [{ id: 42, url: "https://cdn.test/wrong" }] }),
      jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/full", time: 240000 }] }),
    ], { fee: 0 });
    const result = await adapter.getPlaySource("108485", { level: "hires", unblockMode: "force_on", forMining: true });
    expect(result.url).toBe("https://cdn.test/full");
    expect(calls.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("source")).filter(Boolean))
      .toEqual(["byfuns", "unm", "byfuns"]);
  });

  it.each(["auto", "force_on"] as const)("Mining resolves a full third offer internally after previews in %s", async unblockMode => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm", "qijieya"], retries: 1 });
    const preview = () => jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/trial", time: 28839 }] });
    const calls = mockPlaySourceFetch([
      ...(unblockMode === "auto" ? [preview()] : []), jsonResponse({}, 500), preview(),
      jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/full", time: 240000 }] }),
    ], { fee: 1 });
    const result = await runMusicRequest(new Request("https://test.invalid/play-url"), () =>
      adapter.getPlaySource("108485", { level: "hires", unblockMode, forMining: true }));
    expect(result).toMatchObject({ preview: false, url: "https://cdn.test/full", durationMs: 240000 });
    expect(calls.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("source")).filter(Boolean))
      .toEqual(["byfuns", "qijieya", "unm"]);
  });

  it("never hands a preview to Mining even if every authorized candidate is short", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm", "qijieya"] });
    const calls = mockPlaySourceFetch(Array.from({ length: 4 }, () =>
      jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/trial", time: 28839 }] })), { fee: 1 });
    await expect(adapter.getPlaySource("108485", { level: "hires", unblockMode: "auto", forMining: true }))
      .rejects.toMatchObject({ code: 3002, retryable: true });
    expect(calls).toHaveBeenCalledTimes(5);
  });

  it.each([25291762, 4100000])("checks a URL-only direct offer against the recording's catalog size (%i)", async bytes => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm", "qijieya"] });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "HEAD") return headResponse(bytes, "audio/flac");
      if (url.pathname === "/song/detail") return jsonResponse({ songs: [
        { id: 108485, dt: 225013, fee: 1, sq: { size: 25291762 } }] });
      if (url.searchParams.get("source") === "qijieya") return jsonResponse({ data: "https://m1.music.126.net/test" });
      return jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/trial", time: 28839 }] });
    });
    const resolving = adapter.getPlaySource("108485", { level: "hires", unblockMode: "auto", forMining: true });
    if (bytes === 25291762) await expect(resolving).resolves.toMatchObject({
      durationMs: 225013, preview: false, catalogFileMatch: true, level: "lossless" });
    else await expect(resolving).rejects.toMatchObject({ code: 3002 });
  });

  it("overlaps Mining metadata with resolution but never continues to another provider after a global limit", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"], retries: 1 });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (new URL(String(input)).pathname === "/song/detail") return trackDetailResponse();
      await blocked;
      return jsonResponse({ code: 429 }, 429);
    });
    const resolving = adapter.getPlaySource("108485", { level: "hires", unblockMode: "force_on", forMining: true });
    try { await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2)); }
    finally { release(); }
    await expect(resolving).rejects.toMatchObject({ code: 2002 });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("uses the requested ID in a batch and identifies the actual native CDN tier by catalog size", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"] });
    const cdn = "https://m801.music.126.net/full";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "HEAD") return headResponse(28051793);
      if (new URL(String(input)).pathname === "/song/detail") return jsonResponse({ songs: [
        { id: 1365221826, dt: 276447, fee: 1, sq: { size: 28051793, br: 811779 }, hr: { size: 54615282, br: 1580488 } }] });
      return jsonResponse({ data: [
        { id: 1365225156, url: "https://cdn.test/instrumental" },
        { id: 1365221826, url: cdn, level: "jymaster" }] });
    });
    await expect(adapter.getPlaySource("1365221826", { level: "hires", unblockMode: "force_on" }))
      .resolves.toMatchObject({ url: cdn, access: "vip", level: "lossless", bitrate: 811779, preview: false, resolvedVia: "unblock", catalogFileMatch: true });
    const first = new URL(String(fetchMock.mock.calls[0][0]));
    expect([first.pathname, first.searchParams.get("source")]).toEqual(["/song/url/match", "byfuns"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["auto", "force_on"] as const)("recognizes the lossless catalog recording from the direct-ID URL response in %s mode", async unblockMode => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns"] });
    const cdn = "https://m801.music.126.net/full";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "HEAD") return headResponse(29312378);
      const path = new URL(String(input)).pathname;
      if (path === "/song/detail") return jsonResponse({ songs: [
        { id: 436346833, dt: 250653, fee: 1, sq: { size: 29312378, br: 935551 } }] });
      if (path === "/song/url/match") return jsonResponse({ data: cdn });
      return jsonResponse({ data: [{ id: 436346833, url: "https://cdn.test/preview", time: 30040 }] });
    });
    const source = await adapter.getPlaySource("436346833", { level: "hires", unblockMode });
    expect(source).toMatchObject({ url: cdn, preview: false, resolvedVia: "unblock", catalogFileMatch: true });
  });

  it.each([
    [undefined, "https://m801.music.126.net/full", 28051793],
    [108485, "https://cdn.test/full", 28051793],
    [108485, "https://m801.music.126.net/full", 28051800],
  ])("withholds catalog lyric timing without a matching ID, official host and measured size", async (id, url, bytes) => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns"] });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "HEAD") return headResponse(Number(bytes));
      if (new URL(String(input)).pathname === "/song/detail") return jsonResponse({ songs: [
        { id: 108485, dt: 276447, fee: 1, sq: { size: 28051793, br: 811779 } }] });
      return jsonResponse({ data: [{ id, url }] });
    });
    const actual = await adapter.getPlaySource("108485", { level: "lossless", unblockMode: "force_on" });
    expect(actual.url).toBe(url);
    expect(actual.catalogFileMatch).toBeUndefined();
  });

  it("discards a mismatched ID and tries the other authorized source before the official preview", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"] });
    const calls = mockPlaySourceFetch([
      jsonResponse({ data: [{ id: 42, url: "https://cdn.test/wrong" }] }),
      jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/full", time: 240000, level: "hires" }] })
    ]);
    await expect(adapter.getPlaySource("108485", { level: "hires", unblockMode: "force_on" }))
      .resolves.toMatchObject({ url: "https://cdn.test/full", level: "hires", preview: false });
    expect(calls.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("source")).filter(Boolean))
      .toEqual(["byfuns", "unm"]);
  });

  it.each([["jyeffect", "je"], ["dolby", "db"], ["sky", "sk"], ["vivid", "vi"], ["jymaster", "jm"]] as const)(
    "keeps a complete native %s edition even with the high-quality matching preference enabled", async (level, field) => {
      const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"] });
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "HEAD") return headResponse();
        if (url.pathname === "/song/detail") return trackDetailResponse();
        if (url.pathname === "/song/music/detail") return jsonResponse({ data: { songId: 108485, [field]: { size: 10000000 } } });
        expect(url.searchParams.get("unblock")).toBe("false");
        expect(url.searchParams.get("level")).toBe(level);
        return jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/native", level, time: 240000 }] });
      });
      await expect(adapter.getPlaySource("108485", { level, unblockMode: "force_on" }))
        .resolves.toMatchObject({ resolvedVia: "primary", preview: false, level });
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/song/url/match"))).toBe(false);
    });

  it("preserves the match response quality tag when a native preview is replaced and the file cannot be identified", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"] });
    mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview", time: 30000, level: "exhigh" }] }),
      jsonResponse({ data: "https://cdn.test/unknown", level: "lossless" })
    ]);
    const result = await adapter.getPlaySource("108485", { level: "sky", unblockMode: "force_on" });
    expect(result.url).toBe("https://cdn.test/unknown");
    expect(result.level).toBe("lossless");
  });

  describe("same-recording upgrades for a complete ordinary native file", () => {
    it.each(["dolby", "hires"] as const)("uses a second verified direct source before a cross-catalog search for %s", async level => {
      const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm", "qijieya"], retries: 1 });
      const calls: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "HEAD") return headResponse(url.pathname === "/full" ? 49315095 : 9322605);
        if (url.pathname === "/song/detail") return jsonResponse({ songs: [
          { id: 108485, dt: 233013, fee: 0, h: { size: 9322605 }, hr: { size: 49315095, br: 1693125 } }] });
        if (url.pathname === "/song/music/detail") return jsonResponse({ data: {} });
        if (url.pathname === "/song/url/v1") return jsonResponse({ data: [{ id: 108485,
          url: "https://m1.music.126.net/base", time: 233013, level: "exhigh" }] });
        const provider = url.searchParams.get("source")!;
        calls.push(provider);
        return provider === "qijieya" ? jsonResponse({ data: "https://m1.music.126.net/full" }) : jsonResponse({}, 500);
      });
      const result = await runMusicRequest(new Request("https://test.invalid/play-url"), () =>
        adapter.getPlaySource("108485", { level, unblockMode: "force_on" }));
      expect(result).toMatchObject({ level: "hires", preview: false, catalogFileMatch: true, bitrate: 1693125 });
      expect(calls).toEqual(level === "dolby" ? ["qijieya"] : ["byfuns", "qijieya"]);
    });
    const native = "https://m8.music.126.net/native";
    const matched = "https://m8.music.126.net/matched";
    function setup(nativeLevel: string, matchSize: number, onMatch?: (signal: AbortSignal) => Promise<Response>) {
      const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm"] });
      const calls = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "HEAD") return headResponse(url.href === matched ? matchSize : 11065965);
        if (url.pathname === "/song/detail") return trackDetailResponse();
        if (url.pathname === "/song/music/detail") return jsonResponse({ data: { songId: 108485,
          h: { size: 11065965 }, hr: { size: 59653782 }, sq: { size: 33032071 } } });
        if (url.pathname === "/song/url/v1") return jsonResponse({ data: [{ id: 108485, url: native, time: 240000, level: nativeLevel }] });
        if (url.pathname === "/song/url/match") return onMatch ? onMatch(init!.signal!) : jsonResponse({ data: matched });
        throw Error("Unexpected request");
      });
      return { adapter, requests: () => calls.mock.calls.map(([u]) => new URL(String(u))) };
    }
    it.each(["auto", "force_on"] as const)("tries the exact native variant before a single verified upgrade in %s", async mode => {
      const { adapter, requests } = setup("exhigh", 59653782);
      await expect(adapter.getPlaySource("108485", { level: "sky", immerseType: "aac2", unblockMode: mode }))
        .resolves.toMatchObject({ url: matched, level: "hires", preview: false });
      const [first] = requests();
      expect([first.pathname, first.searchParams.get("level"), first.searchParams.get("unblock"), first.searchParams.get("immerseType")])
        .toEqual(["/song/url/v1", "sky", "false", "aac2"]);
      const matches = requests().filter(u => u.pathname === "/song/url/match");
      expect(matches.map(u => [u.searchParams.get("source"), u.searchParams.get("level")])).toEqual([["byfuns", "hires"]]);
    });
    it.each([11065965, 11065966, 500000])("retains the original for a lower, unidentified or short candidate (%i bytes)", async size => {
      const { adapter, requests } = setup("lossless", size);
      await expect(adapter.getPlaySource("108485", { level: "dolby", unblockMode: "auto" }))
        .resolves.toMatchObject({ url: native, level: "lossless", preview: false });
      expect(requests().some(u => u.searchParams.get("source") === "unm")).toBe(false);
    });
    it("retains a playable native file when the optional source is rate limited", async () => {
      const { adapter, requests } = setup("exhigh", 0, async () => jsonResponse({ code: 429 }, 429));
      await expect(adapter.getPlaySource("108485", { level: "sky" })).resolves.toMatchObject({ url: native });
      expect(requests().filter(u => u.pathname === "/song/url/match")).toHaveLength(1);
    });
    it("upgrades a verified SQ fallback through qijieya after the native preview", async () => {
      const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["byfuns", "unm", "qijieya"] });
      const sources: Array<string | null> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "HEAD") return headResponse(url.pathname === "/sq" ? 33032071 : 59653782);
        if (url.pathname === "/song/detail") return trackDetailResponse();
        if (url.pathname === "/song/music/detail") return jsonResponse({ data: { hr: { size: 59653782 }, sq: { size: 33032071 } } });
        if (url.pathname === "/song/url/v1") return jsonResponse({ data: [{ url: native, time: 20000, freeTrialInfo: {} }] });
        const source = url.searchParams.get("source");
        sources.push(source);
        return jsonResponse({ data: "https://m8.music.126.net/" + (source === "byfuns" ? "sq" : "hr") });
      });
      await expect(adapter.getPlaySource("108485", { level: "sky" })).resolves.toMatchObject({ level: "hires", preview: false });
      expect(sources).toEqual(["byfuns", "qijieya"]);
    });
    it("cancels a stalled optional lookup and serves the complete native file", async () => {
      let signal: AbortSignal | undefined;
      const { adapter } = setup("exhigh", 0, async s => {
        signal = s;
        return new Promise((_, reject) => s.addEventListener("abort", () => reject(s.reason), { once: true }));
      });
      await expect(adapter.getPlaySource("108485", { level: "sky" })).resolves.toMatchObject({ url: native });
      expect(signal?.aborted).toBe(true);
    });
    it.each(["hires", "sky"])("starts complete native %s immediately", async level => {
      const { adapter, requests } = setup(level, 0);
      await expect(adapter.getPlaySource("108485", { level: "sky" })).resolves.toMatchObject({ url: native, level });
      expect(requests().some(u => u.pathname === "/song/url/match")).toBe(false);
    });
  });

  it("keeps concurrent immersive variants separate all the way to native playback", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "HEAD") return headResponse();
      if (url.pathname === "/song/detail") return trackDetailResponse();
      return jsonResponse({ data: [{ url: "https://cdn.test/" + url.searchParams.get("immerseType"), level: "sky", time: 240000 }] });
    });
    const variants = ["c512", "ste2"] as const;
    const songs = await Promise.all(variants.map(immerseType => adapter.getPlaySource("108485", { level: "sky", unblockMode: "force_off", immerseType })));
    expect(songs.map(song => song.url)).toEqual(["https://cdn.test/c512", "https://cdn.test/ste2"]);
  });

  it("never falls through to other unblock sources after a rate limit", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm", "msls"] });
    const fetchMock = mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview.mp3", time: 30000 }] }),
      jsonResponse({ code: 429 }, 429)
    ]);
    await expect(adapter.getPlaySource("108485", { unblockMode: "force_on" })).rejects.toMatchObject({ code: 2002 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("scopes an unconfirmed limit and propagates a confirmed NetEase limit: %s", async confirmed => {
    vi.stubEnv("MUSIC_SOURCE_EGRESS_MANAGED", "1");
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("limited", { status: 429, headers: {
      "retry-after": "30", ...(confirmed ? { "x-echo-rate-limited": "netease" } : {})
    } })).mockResolvedValue(trackDetailResponse());
    await expect(adapter.searchTracks({ keyword: "first", page: 1, pageSize: 1 })).rejects.toMatchObject({ code: confirmed ? 2002 : 2010 });
    if (confirmed) await expect(adapter.getTrackDetail("108485")).rejects.toMatchObject({ code: 2002 });
    else await expect(adapter.getTrackDetail("108485")).resolves.toMatchObject({ id: "108485" });
  });

  it("keeps guest and authorized play requests separate and never retains completed URLs", async () => {
    const adapter = createAdapter();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(String(input));
      return jsonResponse({ data: [{ url: `https://cdn.test/${url.searchParams.get("unblock")}.mp3`, time: 30000 }] });
    });
    const [guest, authorized] = await Promise.all([
      adapter.getPlaySource("1", { unblockMode: "force_off" }),
      adapter.getPlaySource("1", { unblockMode: "force_on" })
    ]);
    expect(guest.url).toContain("false.mp3");
    expect(authorized.url).toContain("true.mp3");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await adapter.getPlaySource("1", { unblockMode: "force_on" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("maps search result to Track list", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        result: {
          songCount: 1,
          songs: [
            {
              id: 1001,
              name: "Test Song",
              ar: [{ id: 11, name: "Singer A" }],
              al: { id: 22, name: "Album X", picUrl: "https://p1.music.126.net/cover.png" },
              dt: 240000
            }
          ]
        }
      })
    );

    const result = await adapter.searchTracks({ keyword: "test", page: 1, pageSize: 20 });
    expect(result.total).toBe(1);
    expect(result.items[0].id).toBe("1001");
    expect(result.items[0].artists[0].name).toBe("Singer A");
    expect(result.items[0].album?.coverUrl).toBe("https://p1.music.126.net/cover.png");
  });

  it("enriches missing search covers via batch song detail", async () => {
    const adapter = createAdapter();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/search")) {
        return jsonResponse({
          result: {
            songCount: 1,
            songs: [
              {
                id: 2002,
                name: "No Cover Song",
                ar: [{ id: 1, name: "Artist" }],
                al: { id: 9, name: "Album Without Pic" },
                dt: 180000
              }
            ]
          }
        });
      }
      if (url.includes("/song/detail") || url.includes("ids=")) {
        return jsonResponse({
          songs: [
            {
              id: 2002,
              name: "No Cover Song",
              ar: [{ id: 1, name: "Artist" }],
              al: { id: 9, name: "Album Without Pic", picUrl: "https://p1.music.126.net/enriched.png" },
              dt: 180000
            }
          ]
        });
      }
      return jsonResponse({});
    });

    const result = await adapter.searchTracks({ keyword: "x", page: 1, pageSize: 20 });
    expect(result.items[0].coverUrl).toBe("https://p1.music.126.net/enriched.png");
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("maps artist search result to ArtistSearchItem list", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        result: {
          artistCount: 1,
          artists: [
            {
              id: 7763,
              name: "G.E.M.邓紫棋",
              picUrl: "artist.png",
              musicSize: 419,
              albumSize: 61
            }
          ]
        }
      })
    );

    const result = await adapter.searchArtists({ keyword: "邓紫棋", page: 1, pageSize: 20 });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: "7763",
      name: "G.E.M.邓紫棋",
      coverUrl: "artist.png",
      musicSize: 419,
      albumSize: 61
    });
  });

  it("maps playlist search result to Playlist list", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        result: {
          playlistCount: 1,
          playlists: [
            {
              id: 9001,
              name: "深夜循环",
              coverImgUrl: "playlist.png",
              description: "适合凌晨的歌单"
            }
          ]
        }
      })
    );

    const result = await adapter.searchPlaylists({ keyword: "深夜", page: 1, pageSize: 20 });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: "9001",
      name: "深夜循环",
      coverUrl: "playlist.png",
      description: "适合凌晨的歌单",
      tracks: []
    });
  });

  it("maps lyric response", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        lrc: { lyric: "[00:01.00]hello\n[00:02.00]world" }
      })
    );

    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.trackId).toBe("44");
    expect(lyric.lines).toHaveLength(2);
    expect(lyric.lines[1].text).toBe("world");
  });


  it("uses absolute word timings from the same cached response and keeps each occurrence and companion", async () => {
    const adapter = createAdapter();
    const credit = (t: number, tx: string) => JSON.stringify({ t, c: [{ tx }] });
    const yrc = [
      credit(0, "作词：测试"), credit(1000, "作曲：测试"), "[offset:+20]",
      "[440,2600](440,90,0)短(840,1800,0)长(2840,200,0)尾(3040,0,0)！",
      "[8020,1200](8020,700,0)短(8820,20,0)长(9040,180,0)尾(9220,0,0)！",
      credit(9300, "作词：测试")
    ].join("\n");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:00.40][00:08.00]短长尾！" },
      yrc: { lyric: yrc },
      tlyric: { lyric: "[00:00.40]first\n[00:08.00]second" },
      romalrc: { lyric: "[00:00.40]duan chang wei" }
    }));

    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toHaveLength(4);
    expect(lyric.lines.slice(0, 2)).toEqual([{ timeMs: 0, text: "作词：测试" }, { timeMs: 0, text: "作曲：测试" }]);
    expect(lyric.lines[2]).toEqual({ timeMs: 420, text: "短长尾！", words: [
      { startMs: 420, endMs: 510, text: "短" }, { startMs: 820, endMs: 2620, text: "长" },
      { startMs: 2820, endMs: 3020, text: "尾" }, { startMs: 3020, endMs: 3020, text: "！" }
    ] });
    expect(lyric.lines[3].words?.[0]).toEqual({ startMs: 8000, endMs: 8700, text: "短" });
    expect(lyric.translatedLines).toEqual([{ timeMs: 420, text: "first" }, { timeMs: 8000, text: "second" }]);
    expect(lyric.karaokeLines).toEqual([{ timeMs: 420, text: "duan chang wei" }]);
    expect(await adapter.getTrackLyric("44")).toEqual(lyric);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["https://music.internal.test/lyric/new?id=44"]);
  });

  it("keeps real word timing when the lyric formats differ in spacing, punctuation and line start", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:02.00]等 你！\n[00:06.80](I’ll wait.)\n[00:09.00]新的一句" },
      yrc: { lyric: "[2230,2200](2230,120,0)等(2800,1630,0)你\n[6120,1200](6120,200,0)I'll (6580,740,0)wait\n[9000,300](9000,300,0)另一句" },
      tlyric: { lyric: "[00:06.80]我会等" }
    }));

    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toEqual([
      { timeMs: 2230, text: "等你", words: [
        { startMs: 2230, endMs: 2350, text: "等" }, { startMs: 2800, endMs: 4430, text: "你" }
      ] },
      { timeMs: 6120, text: "I'll wait", words: [
        { startMs: 6120, endMs: 6320, text: "I'll " }, { startMs: 6580, endMs: 7320, text: "wait" }
      ] },
      { timeMs: 9000, text: "新的一句" }
    ]);
    expect(lyric.translatedLines).toEqual([{ timeMs: 6120, text: "我会等" }]);
  });

  it("preserves nearby exact repeats and rejects wider matches with multiple possible occurrences", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:01.00]一二\n[00:01.80]一二\n[00:05.00]三四\n[00:06.30]三四" },
      yrc: { lyric: "[1030,130](1030,50,0)一(1080,80,0)二\n[1830,210](1830,160,0)一(1990,50,0)二\n[5650,200](5650,60,0)三(5710,140,0)四" }
    }));

    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines.map(line => [line.timeMs, line.words?.[0].endMs])).toEqual([
      [1030, 1080], [1830, 1990], [5000, undefined], [6300, undefined]
    ]);
  });

  it("maps one YRC line onto several LRC fragments at the original word boundaries", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:02.25]等你，\n[00:03.35]回来\n[00:05.00]下一段" },
      yrc: { lyric: "[2000,2100](2000,200,0)等(2200,400,0)你(2600,0,0)，(3150,160,0)回(3310,790,0)来" },
      tlyric: { lyric: "[00:02.25]I wait for you\n[00:03.35]to return" }
    }));

    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toEqual([
      { timeMs: 2000, text: "等你，", words: [
        { startMs: 2000, endMs: 2200, text: "等" }, { startMs: 2200, endMs: 2600, text: "你" },
        { startMs: 2600, endMs: 2600, text: "，" }
      ] },
      { timeMs: 3150, text: "回来", words: [
        { startMs: 3150, endMs: 3310, text: "回" }, { startMs: 3310, endMs: 4100, text: "来" }
      ] },
      { timeMs: 5000, text: "下一段" }
    ]);
    expect(lyric.translatedLines).toEqual([
      { timeMs: 2000, text: "I wait for you" }, { timeMs: 3150, text: "to return" }
    ]);
  });

  it("does not invent a new word boundary or accept an incomplete split lyric", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:01.00]一\n[00:01.30]二\n[00:03.00]三\n[00:03.80]其他" },
      yrc: { lyric: "[1000,800](1000,800,0)一二\n[3000,900](3000,200,0)三(3750,100,0)四" }
    }));
    expect((await adapter.getTrackLyric("44")).lines).toEqual([
      { timeMs: 1000, text: "一" }, { timeMs: 1300, text: "二" },
      { timeMs: 3000, text: "三" }, { timeMs: 3800, text: "其他" }
    ]);
  });

  it("reads YRC-only lyrics and their companions while preserving spaces inside words", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      yrc: { lyric: "[1200,2000](1250,200,0)Sing (1900,1050,0)on" },
      tlyric: { lyric: " " }, romalrc: { lyric: "" },
      ytlrc: { lyric: "[00:01.20]继续" }, yromalrc: { lyric: "[00:01.20]jixu" }
    }));
    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toEqual([{ timeMs: 1200, text: "Sing on", words: [
      { startMs: 1250, endMs: 1450, text: "Sing " }, { startMs: 1900, endMs: 2950, text: "on" }
    ] }]);
    expect(lyric.translatedLines).toEqual([{ timeMs: 1200, text: "继续" }]);
    expect(lyric.karaokeLines).toEqual([{ timeMs: 1200, text: "jixu" }]);
  });

  it("retains plain LRC for different versions, ambiguous repetitions and overlapping words", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[offset:-100]\n[00:01.00]开头\n[00:03.00]长音\n[00:05.00]重复\n[00:05.20]重复\n[00:08.00]一二" },
      yrc: { lyric: "[1100,300](1100,300,0)不同\n[8500,500](8500,500,0)长音\n[5200,100](5200,100,0)重复\n[8100,800](8100,600,0)一(8400,100,0)二" }
    }));
    expect((await adapter.getTrackLyric("44")).lines).toEqual([
      { timeMs: 1100, text: "开头" }, { timeMs: 3100, text: "长音" },
      { timeMs: 5100, text: "重复" }, { timeMs: 5300, text: "重复" }, { timeMs: 8100, text: "一二" }
    ]);
  });

  it("falls back on both crossed rows and keeps their legacy translations", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "prefix[00:01.00]A\n[00:01.10]B" },
      tlyric: { lyric: "[00:01.00]甲\n[00:01.10]乙" },
      yrc: { lyric: "[1010,50](1010,50,0)B\n[1090,50](1090,50,0)A" }
    }));
    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toEqual([{ timeMs: 1000, text: "A" }, { timeMs: 1100, text: "B" }]);
    expect(lyric.translatedLines).toEqual([{ timeMs: 1000, text: "甲" }, { timeMs: 1100, text: "乙" }]);
  });

  it("respects the configured legacy endpoint without requesting YRC from elsewhere", async () => {
    const adapter = createAdapter({ lyricPreferNew: false });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ lrc: { lyric: "[00:01.00]仅逐行" } }));
    expect((await adapter.getTrackLyric("44")).lines).toEqual([{ timeMs: 1000, text: "仅逐行" }]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["https://music.internal.test/lyric?id=44"]);
  });

  it("isolates YRC and its companion fields when the supplied recording ID conflicts", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      lrc: { lyric: "[00:01.00]原文" }, yrc: { songId: 45, lyric: "[1000,100](1000,100,0)原文" },
      ytlrc: { lyric: "[00:01.00]foreign translation" }, yromalrc: { lyric: "[00:01.00]foreign romanization" }
    }));
    const lyric = await adapter.getTrackLyric("44");
    expect(lyric.lines).toEqual([{ timeMs: 1000, text: "原文" }]);
    expect(lyric.translatedLines).toBeUndefined();
    expect(lyric.karaokeLines).toBeUndefined();
  });

  it("discards lyrics explicitly attributed to another recording", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({
      songId: 45, lrc: { lyric: "[00:01.00]错版" }, yrc: { lyric: "[1000,100](1000,100,0)错版" }
    }));
    expect((await adapter.getTrackLyric("44")).lines).toEqual([]);
  });

  it("uses safer unblock source defaults when env does not specify any source", async () => {
    const previousBaseUrl = process.env.MUSIC_SOURCE_BASE_URL;
    const previousSources = process.env.MUSIC_SOURCE_UNBLOCK_SOURCES;
    const previousSource = process.env.MUSIC_SOURCE_UNBLOCK_SOURCE;

    process.env.MUSIC_SOURCE_BASE_URL = "https://music.internal.test";
    delete process.env.MUSIC_SOURCE_UNBLOCK_SOURCES;
    delete process.env.MUSIC_SOURCE_UNBLOCK_SOURCE;

    const adapter = createNeteaseLikeAdapterFromEnv();
    expect((adapter as unknown as { config: { unblockSources: string[] } }).config.unblockSources).toEqual([
      "byfuns",
      "unm",
      "qijieya"
    ]);

    if (previousBaseUrl === undefined) {
      delete process.env.MUSIC_SOURCE_BASE_URL;
    } else {
      process.env.MUSIC_SOURCE_BASE_URL = previousBaseUrl;
    }
    if (previousSources === undefined) {
      delete process.env.MUSIC_SOURCE_UNBLOCK_SOURCES;
    } else {
      process.env.MUSIC_SOURCE_UNBLOCK_SOURCES = previousSources;
    }
    if (previousSource === undefined) {
      delete process.env.MUSIC_SOURCE_UNBLOCK_SOURCE;
    } else {
      process.env.MUSIC_SOURCE_UNBLOCK_SOURCE = previousSource;
    }
  });

  it.each(["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "sky", "dolby", "jymaster"] as const)("keeps complete official audio even when the selected %s tier is unavailable", async level => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm", "msls"] });
    const fetchMock = mockPlaySourceFetch([jsonResponse({ data: [{ id: 108485, url: "https://cdn.test/official.mp3", time: 240000, level: "exhigh", br: 320000, type: "mp3" }] })]);
    await expect(adapter.getPlaySource("108485", { level, unblockMode: "auto" })).resolves.toMatchObject({ url: "https://cdn.test/official.mp3", level: "exhigh", preview: false, resolvedVia: "primary" });
    const calls=fetchMock.mock.calls.map(([url])=>new URL(String(url)));
    expect(calls[0].searchParams.get("unblock")).toBe("false");
    expect(calls[0].searchParams.get("level")).toBe(level);
    expect(calls.some(url=>url.pathname==="/song/url/match")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([30000,45000,120000])("uses matching only after the official %i ms audio is confirmed shorter than the song", async time => {
    const adapter=createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    const fetchMock=mockPlaySourceFetch([
      jsonResponse({data:[{url:"https://cdn.test/clip.mp3",time,level:"exhigh"}]}),
      jsonResponse({data:[{url:"https://cdn.test/full.flac",time:240000,level:"lossless"}]})
    ]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/full.flac",preview:false,level:"lossless",resolvedVia:"unblock"});
    const calls=fetchMock.mock.calls.map(([url])=>new URL(String(url))).filter(url=>url.pathname!=="/song/detail"&&url.hostname==="music.internal.test");
    expect(calls.map(url=>url.pathname)).toEqual(["/song/url/v1","/song/url/match"]);
    expect(calls[0].searchParams.get("unblock")).toBe("false");
  });

  it.each([45000,60000,238000,240000])("does not mistake a complete short song or harmless duration rounding for a preview: %i", async time => {
    const duration=time<100000?time:240000;
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm"]});
    const fetchMock=mockPlaySourceFetch([jsonResponse({data:[{url:"https://cdn.test/full.mp3",time,level:"standard"}]})],{trackDurationMs:duration});
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({preview:false,resolvedVia:"primary"});
    expect(fetchMock.mock.calls.some(([url])=>String(url).includes("/song/url/match"))).toBe(false);
  });

  it("does not unlock incomplete audio for an unauthorized listener", async()=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm"]});
    const fetchMock=mockPlaySourceFetch([jsonResponse({data:[{url:"https://cdn.test/preview.mp3",time:30000}]})]);
    await expect(adapter.getPlaySource("108485",{unblockMode:"force_off"})).resolves.toMatchObject({preview:true,resolvedVia:"primary"});
    expect(fetchMock.mock.calls.some(([url])=>String(url).includes("/song/url/match"))).toBe(false);
  });

  it.each([
    {data:[{url:"https://cdn.test/full",level:"lossless"}]},
    {data:{url:"https://cdn.test/full",level:"lossless"}},
    {data:"https://cdn.test/full",level:"lossless"},
    {result:{data:"https://cdn.test/full",level:"lossless"}},
    {url:"https://cdn.test/full",level:"lossless"}
  ])("preserves actual quality in each supported upstream envelope",async payload=>{
    const adapter=createAdapter();
    mockPlaySourceFetch([jsonResponse(payload)]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({level:"lossless",preview:false});
  });

  it.each([
    {name:"trial info",primary:{url:"https://cdn.test/preview",time:240000,freeTrialInfo:{start:0,end:30}}},
    {name:"trial privilege",primary:{url:"https://cdn.test/preview",time:240000,freeTrialPrivilege:{cannotListenReason:1}}},
    {name:"time privilege",primary:{url:"https://cdn.test/preview",time:240000,freeTimeTrialPrivilege:{remainTime:30,type:1}}},
    {name:"empty URL",primary:{url:null}},
    {name:"upstream restriction",primary:{url:"https://cdn.test/preview",time:240000,message:"仅可试听片段"}}
  ])("recovers unavailable official audio: $name",async({primary})=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm"]});
    mockPlaySourceFetch([jsonResponse({data:[primary]}),jsonResponse({data:[{url:"https://cdn.test/full",time:240000,level:"exhigh"}]})]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/full",preview:false,resolvedVia:"unblock"});
  });

  it("tries at most two explicitly configured sources and keeps their order",async()=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm","msls","qijieya"]});
    const fetchMock=mockPlaySourceFetch([
      jsonResponse({data:[{url:"https://cdn.test/preview",time:30000}]}),
      jsonResponse({data:[]}),jsonResponse({data:[{url:"https://cdn.test/full",time:240000}]})
    ]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/full",preview:false});
    const calls=fetchMock.mock.calls.map(([url])=>new URL(String(url))).filter(url=>url.pathname==="/song/url/match");
    expect(calls.map(url=>url.searchParams.get("source"))).toEqual(["unm","msls"]);
  });

  it("retains the official preview when every replacement is also incomplete",async()=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm","msls"]});
    mockPlaySourceFetch([
      jsonResponse({data:[{url:"https://cdn.test/preview",time:30000}]}),
      jsonResponse({data:[{url:"https://cdn.test/other-clip",time:120000}]}),jsonResponse({data:[]})
    ]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/preview",preview:true});
  });

  it("rejects a file that claims full duration but has only preview-sized content",async()=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm"]});
    mockPlaySourceFetch([
      jsonResponse({data:[{url:"https://cdn.test/fake",time:240000,br:320000}]}),
      jsonResponse({data:[{url:"https://cdn.test/full",time:240000}]})
    ],{headResponses:[headResponse(481115),headResponse(9000000)]});
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/full",preview:false,resolvedVia:"unblock"});
  });

  it("keeps an official URL if its HEAD response cannot confirm length",async()=>{
    const adapter=createAdapter({pathPlayUrlUnblock:"/song/url/match",unblockSources:["unm"]});
    mockPlaySourceFetch([jsonResponse({data:[{url:"https://cdn.test/full",time:240000}]})],{headResponses:[headResponseWithoutLength()]});
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({url:"https://cdn.test/full",preview:false,resolvedVia:"primary"});
  });

  it("does not infer a selected special tier for a bare URL with no quality information",async()=>{
    const adapter=createAdapter();
    mockPlaySourceFetch([jsonResponse({data:"https://cdn.test/full"})]);
    const result=await adapter.getPlaySource("108485",{level:"jymaster"});
    expect(result.level).toBeUndefined();
  });

  it.each(["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "sky", "dolby", "jymaster"] as const)("fills an URL-only unblock result with the supported requested %s tier", async level => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    const fetchMock = mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview.mp3", time: 30000, level: "exhigh" }] }),
      jsonResponse({ data: "https://cdn.test/unblocked" })
    ]);
    await expect(adapter.getPlaySource("108485", { level })).resolves.toMatchObject({
      url: "https://cdn.test/unblocked", resolvedVia: "unblock", preview: false, level, levelInferred: true
    });
    const calls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    const spatial = ["jyeffect", "sky", "dolby"].includes(level);
    expect(calls.map(url => url.pathname)).toEqual(["/song/url/v1", "/song/detail", ...(spatial ? ["/song/music/detail"] : []), "/song/url/match", "/unblocked"]);
    expect(calls.find(url => url.pathname === "/song/url/match")!.searchParams.get("level")).toBe(level);
    expect(fetchMock.mock.calls.at(-1)![1]?.method).toBe("HEAD");
  });

  it("uses HTTPS for the official CDN file it verifies and returns to the player", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    const fetchMock = mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview.mp3", time: 30000 }] }),
      jsonResponse({ data: "http://m801.music.126.net/recording.flac?signature=abc", level: "lossless" })
    ]);
    const url = "https://m801.music.126.net/recording.flac?signature=abc";
    await expect(adapter.getPlaySource("108485", { level: "exhigh" })).resolves.toMatchObject({ url, level: "lossless" });
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === url && init?.method === "HEAD")).toBe(true);
  });

  it("preserves an explicit unblock quality report over the requested tier", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview.mp3", time: 30000 }] }),
      jsonResponse({ data: "https://cdn.test/unblocked", level: "lossless" })
    ]);
    const result = await adapter.getPlaySource("108485", { level: "jymaster" });
    expect(result).toMatchObject({ level: "lossless", resolvedVia: "unblock" });
    expect(result.levelInferred).toBeUndefined();
  });

  it.each([false, true])("requests sky when Dolby is missing, independently of whether the menu was opened: %s", async warm => {
    const adapter = createAdapter();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "HEAD") return headResponse();
      if (url.pathname === "/song/detail") return trackDetailResponse();
      if (url.pathname === "/song/music/detail") return jsonResponse({ data: { h: { br: 320000 }, hr: { br: 999000 }, sk: { br: 999000 } } });
      if (url.pathname === "/song/url/v1") return jsonResponse({ data: [{ url: "https://cdn.test/full", time: 240000, level: url.searchParams.get("level") }] });
      throw Error(`Unexpected request: ${url.pathname}`);
    });
    if (warm) await adapter.getTrackQualityAvailability("108485");
    const result = await adapter.getPlaySource("108485", { level: "dolby", unblockMode: "force_on" });
    expect(result).toMatchObject({ level: "sky", resolvedVia: "unblock", preview: false });
    await adapter.getTrackQualityAvailability("108485");
    await expect(adapter.getPlaySource("108485", { level: "dolby", unblockMode: "force_on" })).resolves.toMatchObject({ level: "sky" });
    const calls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(calls.filter(url => url.pathname === "/song/url/v1").map(url => url.searchParams.get("level"))).toEqual(["sky", "sky"]);
    expect(calls.filter(url => url.pathname === "/song/music/detail")).toHaveLength(1);
    expect(calls.filter(url => url.pathname === "/song/detail")).toHaveLength(1);
  });

  it("applies the same spatial fallback when auto mode recovers an official preview through matching", async () => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    const fetchMock = mockPlaySourceFetch([
      jsonResponse({ data: [{ url: "https://cdn.test/preview", time: 30000 }] }),
      jsonResponse({ data: "https://cdn.test/unblocked" })
    ], { spatialLevels: ["sky"] });
    await expect(adapter.getPlaySource("108485", { level: "dolby", unblockMode: "auto" })).resolves.toMatchObject({ level: "sky", resolvedVia: "unblock" });
    const match = fetchMock.mock.calls.map(([url]) => new URL(String(url))).find(url => url.pathname === "/song/url/match")!;
    expect(match.searchParams.get("level")).toBe("sky");
  });

  it.each(["lossless", "hires", "jymaster"] as const)("preserves the existing %s request contract without spatial metadata queries", async level => {
    const adapter = createAdapter();
    const fetchMock = mockPlaySourceFetch([jsonResponse({ data: "https://cdn.test/unblocked" })]);
    await expect(adapter.getPlaySource("108485", { level, unblockMode: "force_on" })).resolves.toMatchObject({ level });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/song/music/detail"))).toBe(false);
  });

  it("keeps matching usable if optional spatial catalog metadata is unavailable", async () => {
    const adapter = createAdapter();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "HEAD") return headResponse();
      if (url.pathname === "/song/detail") return trackDetailResponse();
      if (url.pathname === "/song/music/detail") return jsonResponse({ code: 503 }, 503);
      return jsonResponse({ data: [{ url: "https://cdn.test/full", time: 240000, level: url.searchParams.get("level") }] });
    });
    await expect(adapter.getPlaySource("108485", { level: "dolby", unblockMode: "force_on" })).resolves.toMatchObject({ level: "dolby" });
    expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).searchParams.get("level") === "dolby")).toBe(true);
  });

  it("stops before resolving audio on a spatial metadata rate limit", async () => {
    const adapter = createAdapter();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      return String(input).includes("/song/music/detail") ? jsonResponse({ code: 429 }, 429) : trackDetailResponse();
    });
    await expect(adapter.getPlaySource("108485", { level: "dolby", unblockMode: "force_on" })).rejects.toMatchObject({ code: 2002 });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/song/url/"))).toBe(false);
  });

  it.each([
    [0, "free"], [8, "free"], [1, "vip"], [4, "paid"], [16, undefined], [undefined, undefined]
  ] as const)("reports track access from official fee %s without another metadata request", async (fee, access) => {
    const adapter = createAdapter({ pathPlayUrlUnblock: "/song/url/match", unblockSources: ["unm"] });
    const fetchMock = mockPlaySourceFetch([jsonResponse({ data: "https://cdn.test/unblocked" })], { fee });
    const result = await adapter.getPlaySource("108485", { level: "jymaster", unblockMode: "force_on" });
    expect(result).toMatchObject({ resolvedVia: "unblock", level: "jymaster" });
    expect(result.access).toBe(access);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/song/detail"))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reports a missing ordinary MP3 tier from its actual bitrate",async()=>{
    const adapter=createAdapter();
    mockPlaySourceFetch([jsonResponse({data:{url:"https://cdn.test/full",time:240000,type:"mp3",br:320000}})]);
    await expect(adapter.getPlaySource("108485",{level:"jymaster"})).resolves.toMatchObject({level:"exhigh"});
  });

  it("does not turn a duration-metadata outage into a failed official playback",async()=>{
    const adapter=createAdapter();
    const fetchMock=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
      const url=String(input);
      if(url.includes("/song/detail"))return jsonResponse({code:503},503);
      if(init?.method==="HEAD")return headResponse();
      return jsonResponse({data:[{url:"https://cdn.test/full",time:240000,level:"exhigh"}]});
    });
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({preview:false,level:"exhigh"});
    expect(fetchMock.mock.calls.some(([url])=>String(url).includes("/song/url/match"))).toBe(false);
  });

  it("preserves URL expiration separately from media duration",async()=>{
    const adapter=createAdapter();
    mockPlaySourceFetch([jsonResponse({data:[{url:"https://cdn.test/full",time:240000,expi:1200}]})]);
    await expect(adapter.getPlaySource("108485")).resolves.toMatchObject({ttlSeconds:1200});
  });

  it("maps banner targetType to executable discover item type with external link fallback", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/search/hot/detail")) {
        return jsonResponse({ data: [] });
      }
      if (url.includes("/search/default")) {
        return jsonResponse({ data: { realkeyword: "晴天" } });
      }
      if (url.includes("/search/suggest/pc")) {
        return jsonResponse({ data: { suggests: [] } });
      }
      if (url.includes("/banner")) {
        return jsonResponse({
          banners: [
            {
              targetId: 11,
              targetType: 1,
              typeTitle: "单曲",
              copywriter: "track",
              imageUrl: "track.png"
            },
            {
              targetId: 22,
              targetType: 1000,
              typeTitle: "歌单",
              copywriter: "playlist",
              imageUrl: "playlist.png"
            },
            {
              targetId: 0,
              targetType: 3000,
              typeTitle: "活动",
              copywriter: "external",
              imageUrl: "external.png",
              url: "https://example.com/activity"
            }
          ]
        });
      }
      if (url.includes("/personalized")) {
        return jsonResponse({ result: [] });
      }
      if (url.includes("/toplist/detail")) {
        return jsonResponse({ list: [] });
      }
      if (url.includes("/top/playlist/highquality")) {
        return jsonResponse({ playlists: [] });
      }
      return jsonResponse({});
    });

    const discover = await adapter.getDiscoverData();
    const bannerBlock = discover.blocks.find((block) => block.id === "discover-banner");
    expect(bannerBlock?.items).toHaveLength(3);
    expect(bannerBlock?.items[0]).toMatchObject({
      type: "track",
      targetId: "11"
    });
    expect(bannerBlock?.items[1]).toMatchObject({
      type: "playlist",
      targetId: "22"
    });
    expect(bannerBlock?.items[2]).toMatchObject({
      type: "banner",
      linkUrl: "https://example.com/activity"
    });
  });
});
