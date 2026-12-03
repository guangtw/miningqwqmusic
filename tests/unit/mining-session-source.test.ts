import { describe, expect, it } from "vitest";
import { miningSessionCookie, miningSessionOwner, recentSessionSource, rememberSessionSource } from "@/src/lib/music/session-play-source";

const track = "42";
const req = (token: string) => new Request("https://site.invalid", { headers: { cookie: "other=one; mqm_refresh_token=" + token } });

describe("session-scoped Mining sources", () => {
  it("accepts the entire base64url token alphabet and rejects embedded whitespace", () => {
    const token = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    expect(miningSessionCookie(req(token))).toBe("mqm_refresh_token=" + token);
    expect(miningSessionCookie(req("bad value"))).toBeUndefined();
  });

  it("reuses only the exact listening session, recording, grant version and source mode", () => {
    const request = req("session-scoped");
    const owner = miningSessionOwner(miningSessionCookie(request)!);
    const url = "https://example.invalid/source.flac";
    rememberSessionSource(request, track, 3, "auto", { trackId: track, url, level: "hires",
      preview: false, durationMs: 90000, access: "free", resolvedVia: "primary" });
    expect(recentSessionSource(owner, track, 3, "auto")?.url).toBe(url);
    expect(recentSessionSource("different", track, 3, "auto")).toBeUndefined();
    expect(recentSessionSource(owner, "43", 3, "auto")).toBeUndefined();
    expect(recentSessionSource(owner, track, 4, "auto")).toBeUndefined();
    expect(recentSessionSource(owner, track, 3, "force_off")).toBeUndefined();
  });
});
