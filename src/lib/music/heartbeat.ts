import type { SimilarTracks, Track } from "@/src/types/music";

export type HeartbeatPick =
  | { kind: "favorite"; track: Track }
  | { kind: "discovery"; track: Track; seedId: string };

function artistKeys(track: Track): string[] {
  return track.artists.map(artist =>
    artist.id && artist.id !== "0" ? artist.id : artist.name.trim().toLowerCase(),
  ).filter(Boolean);
}

/** Known tracks only. On refill, pass the seeds already tried in this session. */
export function selectHeartbeatSeeds(current: Track | null, favorites: readonly Track[], tried: ReadonlySet<string>): Track[] {
  const seeds: Track[] = [];
  const currentArtists = new Set(current ? artistKeys(current) : []);
  const add = (track: Track) => {
    if (/^(?:[1-9]\d{0,19}|mock-\d+)$/.test(track.id) && !tried.has(track.id) && !seeds.some(seed => seed.id === track.id)) {
      seeds.push(track);
    }
  };
  if (current) add(current);
  for (const track of favorites) {
    if (artistKeys(track).some(artist => currentArtists.has(artist))) add(track);
    if (seeds.length === 2) return seeds;
  }
  for (const track of favorites) {
    add(track);
    if (seeds.length === 2) break;
  }
  return seeds;
}

// Keep distinct performances by unrelated artists. Ignore familiar edition labels
// when the lead artist and base title are otherwise the same.
function recordingKey(track: Track): string | undefined {
  const artist = artistKeys(track)[0];
  const title = track.name.normalize("NFKC").trim().toLowerCase()
    .replace(/\s*[([](?:live\b|remaster(?:ed)?\b|现场|重制)[^\])]*[\])]$/i, "").trim();
  return artist && title ? JSON.stringify([artist, title]) : undefined;
}

/** A short continuation after the current track. Inputs stay on the caller's device. */
export function buildHeartbeatBatch(
  groups: readonly SimilarTracks[],
  favorites: readonly Track[],
  excluded: readonly Track[],
): HeartbeatPick[] {
  const excludedIds = new Set(excluded.map(track => track.id));
  const excludedRecordings = new Set(excluded.map(recordingKey).filter(Boolean));
  const knownRecordings = new Set([...excludedRecordings, ...favorites.map(recordingKey).filter(Boolean)]);
  const knownIds = new Set([...excludedIds, ...favorites.map(track => track.id), ...groups.map(group => group.seedId)]);
  const discoveryArtists = new Set<string>();
  const discoveryAlbums = new Set<string>();
  const discoveries: HeartbeatPick[] = [];

  // Inspect each seed's first result before its runner-up. Only discoveries
  // compete for these slots, so a prolific artist cannot fill the whole batch.
  const depth = Math.max(0, ...groups.map(group => group.tracks.length));
  for (let rank = 0; rank < depth && discoveries.length < 2; rank++) {
    for (const group of groups) {
      const track = group.tracks[rank];
      if (!track || knownIds.has(track.id)) continue;
      const recording = recordingKey(track);
      const artists = artistKeys(track);
      const album = track.album?.id;
      if ((recording && knownRecordings.has(recording)) || artists.some(id => discoveryArtists.has(id)) ||
          (album && album !== "0" && discoveryAlbums.has(album))) continue;
      discoveries.push({ kind: "discovery", track, seedId: group.seedId });
      knownIds.add(track.id);
      if (recording) knownRecordings.add(recording);
      for (const id of artists) discoveryArtists.add(id);
      if (album) discoveryAlbums.add(album);
      if (discoveries.length === 2) break;
    }
  }
  const eligibleFavorite = (track: Track) => !excludedIds.has(track.id) && !excludedRecordings.has(recordingKey(track));
  const seedIds = new Set(groups.map(group => group.seedId));
  const familiar = favorites.find(track => seedIds.has(track.id) && eligibleFavorite(track)) ?? favorites.find(eligibleFavorite);
  if (familiar) discoveries.splice(1, 0, { kind: "favorite", track: familiar });
  return discoveries;
}
