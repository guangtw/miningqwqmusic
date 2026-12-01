import { runMusicRequest } from "@/src/lib/music/request-context";
import { getDownloadSource } from "@/src/lib/music/service";
import { AppError } from "@/src/lib/errors";
import { toPlayQualityLevel } from "@/src/lib/play-quality";
import { requestsOfflineAudio } from "@/src/lib/music/offline-audio";
import { runApiRoute } from "@/src/lib/api-route";

type Context = {
  params: Promise<{ id: string }>;
};

async function handleGET(request: Request, context: Context) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const level = (searchParams.get("level") ?? "").trim() || undefined;
  if (!requestsOfflineAudio(searchParams.get("offline"))) return runApiRoute(() => getDownloadSource(id, level));
  const response = await runApiRoute(async () => {
    const quality = toPlayQualityLevel(level);
    if (!quality || !/^[1-9][0-9]{0,19}$/.test(id)) throw new AppError("歌曲或音质参数无效。", { code: 4001, status: 400 });
    const source = await getDownloadSource(id, quality, true);
    if (!source.offline || source.trackId !== id) throw new AppError("此音源不支持保存到 App。", { code: 3011, status: 404 });
    return source;
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function GET(request: Request, context: Context) {
  return runMusicRequest(request, () => handleGET(request, context));
}
