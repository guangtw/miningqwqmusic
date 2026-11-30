import { runApiRoute } from "@/src/lib/api-route";
import { runMusicRequest } from "@/src/lib/music/request-context";
import { getSimilarTracks } from "@/src/lib/music/service";

export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return runMusicRequest(request, () => runApiRoute(async () => {
    const { id } = await context.params;
    return getSimilarTracks(id);
  }));
}
