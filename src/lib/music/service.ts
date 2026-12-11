import { supplementLyrics } from './supplemental-lyrics';
import type { ApiPlaySource, ApiPlaySourceRequestOptions, ApiQualityAvailability } from "@/src/lib/music/quality";
import { AppError } from "@/src/lib/errors";
import type { ArtistSearchInput } from "@/src/lib/music/adapter";
import type { MusicSourceAdapter } from "@/src/lib/music/adapter";
import type { TrackSearchInput } from "@/src/lib/music/adapter";
import { createMockMusicAdapter } from "@/src/lib/music/providers/mock";
import { createNeteaseLikeAdapterFromEnv } from "@/src/lib/music/providers/netease-like";
import type {
  AlbumDetail,
  ArtistSearchItem,
  ArtistDetail,
  DiscoverData,
  DownloadSource,
  PagedResult,
  Playlist,
  SceneData,
  SearchAssist,
  SongInsight,
  SimilarTracks,
  ToplistItem,
  Track,
  TrackLyric
} from "@/src/types/music";

let adapter: MusicSourceAdapter | null = null;

function envEnabled(key: string, fallback = false): boolean {
  const value = process.env[key];
  if (!value) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function getAdapter() {
  if (!adapter) {
    const forceMock = envEnabled("MUSIC_SOURCE_MOCK_ENABLED", false);
    const hasBaseUrl = Boolean(process.env.MUSIC_SOURCE_BASE_URL);

    if (forceMock) {
      adapter = createMockMusicAdapter();
    } else if (!hasBaseUrl) {
      throw new AppError("Missing MUSIC_SOURCE_BASE_URL", {
        code: 2007,
        status: 500,
        retryable: false
      });
    } else {
      adapter = createNeteaseLikeAdapterFromEnv();
    }
  }
  return adapter;
}

export async function searchTracks(input: TrackSearchInput): Promise<PagedResult<Track>> {
  try {
    return await getAdapter().searchTracks(input);
  } catch (error) {
    const fallbackToMock = envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false);
    if (!fallbackToMock) throw error;

    return createMockMusicAdapter().searchTracks(input);
  }
}

export async function searchArtists(input: ArtistSearchInput): Promise<PagedResult<ArtistSearchItem>> {
  try {
    return await getAdapter().searchArtists(input);
  } catch (error) {
    const fallbackToMock = envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false);
    if (!fallbackToMock) throw error;

    return createMockMusicAdapter().searchArtists(input);
  }
}

export async function searchPlaylists(input: TrackSearchInput): Promise<PagedResult<Playlist>> {
  try {
    return await getAdapter().searchPlaylists(input);
  } catch (error) {
    const fallbackToMock = envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false);
    if (!fallbackToMock) throw error;

    return createMockMusicAdapter().searchPlaylists(input);
  }
}

export async function getTrack(trackId: string): Promise<Track> {
  try {
    return await getAdapter().getTrackDetail(trackId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getTrackDetail(trackId);
  }
}

export async function getSimilarTracks(seedId: string): Promise<SimilarTracks> {
  if (!/^[1-9]\d{0,19}$/.test(seedId) && !(envEnabled("MUSIC_SOURCE_MOCK_ENABLED") && /^mock-\d+$/.test(seedId))) {
    throw new AppError("无效的种子歌曲 ID", { code: 1001, status: 400 });
  }
  return { seedId, tracks: await getAdapter().getSimilarTracks(seedId) };
}

export async function getTrackQualityAvailability(trackId: string): Promise<ApiQualityAvailability> {
  try {
    return await getAdapter().getTrackQualityAvailability(trackId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getTrackQualityAvailability(trackId);
  }
}

export async function getPlaySource(trackId: string, options?: ApiPlaySourceRequestOptions): Promise<ApiPlaySource> {
  try {
    return await getAdapter().getPlaySource(trackId, options);
  } catch (error) {
    if (options?.forOffline || !envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getPlaySource(trackId, options);
  }
}

// Playback eligibility only. Never fetch or hand this URL to the renderer.
export async function hasFullMiningPlayback(trackId: string) {
  if (envEnabled("MUSIC_SOURCE_MOCK_ENABLED")) return false;
  const source = await getAdapter().getPlaySource(trackId, { level: "hires", unblockMode: "auto" });
  return source.trackId === trackId && !!source.url && source.preview === false && !source.restrictionReason &&
    !!source.access && (source.resolvedVia === "primary" || source.resolvedVia === "unblock");
}

export async function getTrackLyric(trackId: string, enrich = false): Promise<TrackLyric> {
  try {
    const source = getAdapter();
    const lyric = await source.getTrackLyric(trackId);
    if (!enrich || envEnabled("MUSIC_SOURCE_MOCK_ENABLED") || !envEnabled("MUSIC_SOURCE_LYRIC_PREFER_NEW", true)) return lyric;
    return await supplementLyrics(lyric, () => source.getTrackDetail(trackId));
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getTrackLyric(trackId);
  }
}

export async function getPlaylist(playlistId: string): Promise<Playlist> {
  try {
    return await getAdapter().getPlaylist(playlistId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getPlaylist(playlistId);
  }
}

export async function getSearchAssist(keyword: string): Promise<SearchAssist> {
  try {
    return await getAdapter().getSearchAssist(keyword);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getSearchAssist();
  }
}

export async function getDiscoverData(): Promise<DiscoverData> {
  try {
    return await getAdapter().getDiscoverData();
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getDiscoverData();
  }
}

export async function getToplist(): Promise<ToplistItem[]> {
  try {
    return await getAdapter().getToplist();
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getToplist();
  }
}

export async function getAlbumDetail(albumId: string): Promise<AlbumDetail> {
  try {
    return await getAdapter().getAlbumDetail(albumId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getAlbumDetail(albumId);
  }
}

export async function getArtistDetail(artistId: string): Promise<ArtistDetail> {
  try {
    return await getAdapter().getArtistDetail(artistId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getArtistDetail(artistId);
  }
}

export async function getTrackInsight(trackId: string): Promise<SongInsight> {
  try {
    return await getAdapter().getTrackInsight(trackId);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getTrackInsight(trackId);
  }
}

export async function getDownloadSource(trackId: string, level?: string, forOffline = false): Promise<DownloadSource> {
  try {
    return await getAdapter().getDownloadSource(trackId, level, forOffline);
  } catch (error) {
    if (forOffline || !envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getDownloadSource(trackId, level);
  }
}

export async function getSatiScene(tag?: string): Promise<SceneData> {
  try {
    return await getAdapter().getSatiScene(tag);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getSatiScene();
  }
}

export async function getSportScene(bpm: number): Promise<SceneData> {
  try {
    return await getAdapter().getSportScene(bpm);
  } catch (error) {
    if (!envEnabled("MUSIC_SOURCE_MOCK_FALLBACK", false)) throw error;
    return createMockMusicAdapter().getSportScene(bpm);
  }
}

/** Comments must never silently fall back to fabricated mock data. */
export async function getTrackComments(trackId: string, query: import("@/src/types/music").TrackCommentQuery) {
  return getAdapter().getTrackComments(trackId, query);
}

export function peekTrackQualityAvailability(trackId: string) {
  return getAdapter().peekTrackQualityAvailability?.(trackId);
}
