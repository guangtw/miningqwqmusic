import { describe, expect, it } from "vitest";
import { buildHeartbeatBatch, selectHeartbeatSeeds } from "@/src/lib/music/heartbeat";
import type { Track } from "@/src/types/music";

const song = (id: string, artist: string, name = id, album = id): Track => ({
  id, name, artists: [{ id: artist, name: artist }], album: { id: album, name: album }, durationMs: 100000,
});
const seed = song("1", "A");
const second = song("2", "A");
const third = song("3", "B");

describe("heartbeat continuation", () => {
  it("starts at the current track, rotates tried seeds and ignores device-only songs", () => {
    const favorites = [song("device:abc", "A"), third, second, second];
    expect(selectHeartbeatSeeds(seed, favorites, new Set())).toEqual([seed, second]);
    expect(selectHeartbeatSeeds(seed, favorites, new Set(["1", "2"]))).toEqual([third]);
    expect(selectHeartbeatSeeds(null, [], new Set())).toEqual([]);
  });

  it("mixes real favorites and discoveries, with the contributing seed attached", () => {
    const a = song("4", "C"), b = song("5", "D");
    expect(buildHeartbeatBatch([
      { seedId: "1", tracks: [a, b] }, { seedId: "2", tracks: [b] },
    ], [seed, third, second], [seed])).toEqual([
      { kind: "discovery", seedId: "1", track: a }, { kind: "favorite", track: second },
      { kind: "discovery", seedId: "2", track: b },
    ]);
  });

  it("filters duplicates, known versions, recent skips and repeated artists or albums", () => {
    const first = song("4", "C", "Track", "X");
    const other = song("9", "E", "Other", "Z");
    const groups = [{ seedId: seed.id, tracks: [seed, song("7", "A", "1 (Live)"), third, first, first] },
      { seedId: second.id, tracks: [third, second, song("6", "A", "1 (Remastered)"), song("8", "D", "Bonus", "X"), other] }];
    expect(buildHeartbeatBatch(groups, [seed, second], [seed, third]).map(pick => pick.track.id)).toEqual(["4", "2", "9"]);
    expect(buildHeartbeatBatch([{ seedId: "1", tracks: [first, song("8", "C")] }], [], [])).toHaveLength(1);
  });

  it("stays finite when sources have no discoveries or all tracks are excluded", () => {
    expect(buildHeartbeatBatch([], [seed, second], [seed])).toEqual([{ kind: "favorite", track: second }]);
    expect(buildHeartbeatBatch([], [seed], [seed])).toEqual([]);
  });
});
