import type { ApiPlaySource, ApiPlaySourceRequestOptions, ApiQualityAvailability } from "@/src/lib/music/quality";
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
  ToplistItem,
  Track,
  TrackLyric
} from "@/src/types/music";

export type MusicSearchInput = {
  keyword: string;
  page: number;
  pageSize: number;
};

export type TrackSearchInput = MusicSearchInput;
export type ArtistSearchInput = MusicSearchInput;

export interface MusicSourceAdapter {
  getTrackComments(trackId: string, query: import("@/src/types/music").TrackCommentQuery): Promise<import("@/src/types/music").TrackCommentPage>;
  searchTracks(input: TrackSearchInput): Promise<PagedResult<Track>>;
  searchArtists(input: ArtistSearchInput): Promise<PagedResult<ArtistSearchItem>>;
  searchPlaylists(input: TrackSearchInput): Promise<PagedResult<Playlist>>;
  getTrackDetail(trackId: string): Promise<Track>;
  getSimilarTracks(seedId: string): Promise<Track[]>;
  getTrackQualityAvailability(trackId: string): Promise<ApiQualityAvailability>;
  peekTrackQualityAvailability?(trackId: string): ApiQualityAvailability | undefined;
  getPlaySource(trackId: string, options?: ApiPlaySourceRequestOptions): Promise<ApiPlaySource>;
  getTrackLyric(trackId: string): Promise<TrackLyric>;
  getPlaylist(playlistId: string): Promise<Playlist>;
  getSearchAssist(keyword: string): Promise<SearchAssist>;
  getDiscoverData(): Promise<DiscoverData>;
  getToplist(): Promise<ToplistItem[]>;
  getAlbumDetail(albumId: string): Promise<AlbumDetail>;
  getArtistDetail(artistId: string): Promise<ArtistDetail>;
  getTrackInsight(trackId: string): Promise<SongInsight>;
  getDownloadSource(trackId: string, level?: string, forOffline?: boolean): Promise<DownloadSource>;
  getSatiScene(tag?: string): Promise<SceneData>;
  getSportScene(bpm: number): Promise<SceneData>;
}
