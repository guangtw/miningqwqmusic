// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const select = createRequire(import.meta.url)("../../ops/scripts/recording-match.cjs");
const track = (name: string, artist: string, duration = 276447, album = "我曾") =>
  ({ name, artists: [{ name: artist }], duration, album: { name: album } });
const requested = track("四块五", "隔壁老樊");
const high = (task: () => unknown, level = "hires", signal = new AbortController().signal) =>
  select.withPlaybackQuality("/song/url/match?source=unm&level=" + level, signal, task);

describe("Enhanced recording matches", () => {
  it("selects the album version even when the 3D version wins the duration tie", () => {
    const original = track("四块五", "隔壁老樊_樊凯杰", 276000);
    const wrong = [
      track("四块五 (3D环绕版)", "隔壁老樊", 276000),
      track("四块五（伴奏）", "隔壁老樊"),
      track("四块五", "其他歌手"), track("四块五", "隔壁老樊", 30000)
    ];
    expect(select([...wrong, original], requested)).toBe(original);
    expect(select(wrong, requested)).toBeUndefined();
    expect(select([track("四块五", "隔壁老樊_其他歌手", 276000, "别的专辑")], requested)).toBeUndefined();
    expect(select([requested], wrong[1])).toBeUndefined();
  });

  it("rejects a different recording when only the album identifies the live or instrumental edition", () => {
    const live = track("四块五", "隔壁老樊", requested.duration, "隔壁老樊巡回演唱会");
    const instrumental = track("四块五", "隔壁老樊", requested.duration, "我曾 (Instrumental)");
    const compilation = track("四块五", "隔壁老樊", requested.duration, "精选集");
    expect(select([live, instrumental], requested)).toBeUndefined();
    expect(select([requested], live)).toBeUndefined();
    expect(select([instrumental], live)).toBeUndefined();
    expect(select([compilation], requested)).toBe(compilation);
    expect(select([live], live)).toBe(live);
  });

  it("prefers the correct album among eligible versions and preserves guests and ordinary quality", async () => {
    expect(select([track("四块五", "隔壁老樊", 276447, "合辑"), requested], requested)).toBe(requested);
    const readFlag = async () => { await Promise.resolve(); return select.ENABLE_FLAC; };
    await expect(Promise.all([high(readFlag), high(readFlag, "standard"),
      select.withPlaybackQuality("/song/url/v1?level=hires&unblock=false", undefined, readFlag)]))
      .resolves.toEqual([true, false, false]);
  });

  it("keeps a full FLAC in preference to an early MP3 and a preview-sized FLAC", async () => {
    const offers = { mp3: { br: 320000, size: 11060205, url: "mp3" },
      clip: { br: 999000, size: 500000, url: "clip" }, full: { br: 999000, size: 54615282, url: "full" } };
    const native = vi.fn(async (_id, [source]: Array<keyof typeof offers>) => offers[source]);
    const find = vi.fn(async () => requested);
    const match = select.matchWithQuality(native, find);
    await expect(high(() => match("1365221826", ["mp3", "clip", "full"]))).resolves.toEqual(offers.full);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("recovers full ordinary audio if high-format lookups fail, with no retry after cancellation", async () => {
    const native = vi.fn(async () => {
      if (select.ENABLE_FLAC) throw Error("No FLAC");
      return { br: 320000, size: 11060205, url: "ordinary" };
    });
    const match = select.matchWithQuality(native, async () => requested);
    await expect(high(() => match("1", ["bodian"]))).resolves.toMatchObject({ url: "ordinary" });
    expect(native).toHaveBeenCalledTimes(2);
    native.mockClear();
    const aborted = AbortSignal.abort();
    await expect(high(() => match("1", ["bodian"]), "hires", aborted)).rejects.toThrow();
    expect(native.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("rejects a FLAC whose file header describes only a preview even if its byte size is large", async () => {
    const bytes = Buffer.alloc(42);
    bytes.write("fLaC");
    bytes.writeUIntBE(34, 5, 3);
    bytes.writeBigUInt64BE((48000n << 44n) | (23n << 36n) | 1440000n, 18);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(bytes, { status: 206 }));
    const native = vi.fn(async (_id, [source]) => source === "clip"
      ? { br: 999000, size: 7000000, url: "https://audio.test/clip" }
      : { br: 320000, size: 11060205, url: "full" });
    try {
      const match = select.matchWithQuality(native, async () => requested);
      await expect(high(() => match("1", ["clip", "complete"]))).resolves.toMatchObject({ url: "full" });
      expect(fetch).toHaveBeenCalledOnce();
    } finally { fetch.mockRestore(); }
  });

  it("requests the higher same-ID file and falls back to the upstream lossless lookup", async () => {
    const original = vi.fn(async () => "native-lossless");
    const cdn = "https://m801.music.126.net/original.flac";
    const http = { get: vi.fn().mockResolvedValueOnce({ headers: { location: cdn } }).mockRejectedValueOnce(Error("timeout")) };
    const byfuns = select.byfunsWithQuality(original, http);
    await expect(high(() => byfuns("42"), "jymaster")).resolves.toBe(cdn);
    expect(http.get.mock.calls.map(([, config]) => config.params)).toEqual([
      { id: "42", level: "hires" }]);
    await expect(high(() => byfuns("42"))).resolves.toBe("native-lossless");
    expect(original).toHaveBeenCalledWith("42");
  });

  it("requests the public lossless option from qijieya for high tiers only", async () => {
    const original = vi.fn(async () => "ordinary");
    const cdn = "https://m801.music.126.net/track.flac";
    const http = { get: vi.fn().mockResolvedValueOnce({ headers: { location: cdn } })
      .mockResolvedValueOnce({ headers: { location: "https://foreign.test/track.flac" } }) };
    const lookup = select.qijieyaWithQuality(original, http);
    await expect(high(() => lookup("42"))).resolves.toBe(cdn);
    expect(http.get.mock.calls[0][1].params).toEqual({ id: "42", type: "url", br: 2000 });
    await expect(high(() => lookup("42"))).resolves.toBe("ordinary");
    await expect(high(() => lookup("42"), "standard")).resolves.toBe("ordinary");
    expect(http.get).toHaveBeenCalledTimes(2);
  });
});
