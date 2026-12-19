import { boundedInteger } from "@/src/lib/api-pagination";
import { runApiRoute } from "@/src/lib/api-route";
import { AppError } from "@/src/lib/errors";
import type { MusicSearchInput } from "@/src/lib/music/adapter";
import { runMusicRequest } from "@/src/lib/music/request-context";
import type { PagedResult } from "@/src/types/music";

export function runMusicSearchRoute<T>(
  request: Request,
  search: (input: MusicSearchInput) => Promise<PagedResult<T>>
) {
  return runMusicRequest(request, () => runApiRoute(async () => {
    const { searchParams } = new URL(request.url);
    const keyword = (searchParams.get("q") ?? "").trim();
    const page = boundedInteger(searchParams.get("page"), 1, 10000);
    const pageSize = boundedInteger(searchParams.get("pageSize"), 20, 50);

    if (!keyword) {
      throw new AppError("Query parameter q is required", { code: 4001, status: 400 });
    }

    return search({ keyword, page, pageSize });
  }));
}
