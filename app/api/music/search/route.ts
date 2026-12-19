import { runMusicSearchRoute } from "@/src/lib/music/search-route";
import { searchTracks } from "@/src/lib/music/service";

export function GET(request: Request) {
  return runMusicSearchRoute(request, searchTracks);
}
