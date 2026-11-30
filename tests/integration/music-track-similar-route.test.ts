import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/music/track/[id]/similar/route";

function read(id: string) {
  return GET(new Request(`http://localhost/api/music/track/${id}/similar?limit=100&offset=5`, {
    headers: { Cookie: "session=test", Authorization: "Bearer test" },
  }), { params: Promise.resolve({ id }) });
}

const upstream = (data: unknown) => Response.json(data);

describe("similar-track candidates", () => {
  beforeEach(() => {
    vi.stubEnv("MUSIC_SOURCE_MOCK_ENABLED", "false");
    vi.stubEnv("MUSIC_SOURCE_MOCK_FALLBACK", "true");
    vi.stubEnv("MUSIC_SOURCE_BASE_URL", "http://similar.example.test");
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("shares anonymous reads and returns only Track metadata in upstream order", async () => {
    const song = { id: 103, name: "A", artists: [{ id: 11, name: "X" }], album: { id: 22, name: "B" },
      duration: 12345, mp3Url: "private", privilege: { ignored: true } };
    const fetch = vi.fn(async () => upstream({ code: 200, songs: [
      { ...song, id: 101 }, song, song, { ...song, id: 102, name: "C" },
    ] }));
    vi.stubGlobal("fetch", fetch);
    const [a, b] = await Promise.all([read("101"), read("101")]);
    expect(await a.json()).toMatchObject({ code: 0, data: { seedId: "101", tracks: [
      { id: "103", name: "A", durationMs: 12345, artists: [{ id: "11", name: "X" }] }, { id: "102" },
    ] } });
    const payload = await b.json();
    expect(Object.keys(payload.data.tracks[0]).sort()).toEqual(["album", "artists", "durationMs", "id", "name"]);
    await read("101");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("http://similar.example.test/simi/song?id=101&limit=5", expect.anything());
    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    expect(new Headers(init?.headers).has("cookie")).toBe(false);
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  it("distinguishes missing or malformed data from a successful empty result and permits recovery", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(upstream({ code: 200 }))
      .mockResolvedValueOnce(upstream({ code: 200, songs: [] }));
    vi.stubGlobal("fetch", fetch);
    expect((await read("201")).status).toBe(502);
    expect(await (await read("201")).json()).toMatchObject({ code: 0, data: { seedId: "201", tracks: [] } });
  });

  it("rejects device IDs before contacting the provider", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect((await read("device-1")).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves upstream cooldowns", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "45" } })));
    const response = await read("301");
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(45);
  });
});
