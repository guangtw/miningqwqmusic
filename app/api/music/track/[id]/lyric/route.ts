import { runMusicRequest } from "@/src/lib/music/request-context";
import { failure, success } from "@/src/lib/api-response";
import { toAppError } from "@/src/lib/errors";
import { getTrackLyric } from "@/src/lib/music/service";
import { createTraceId } from "@/src/lib/trace";

type Context = {
  params: Promise<{ id: string }>;
};

async function handleGET(request: Request, context: Context) {
  const traceId = createTraceId();
  try {
    const { id } = await context.params;
    const data = await getTrackLyric(id, new URL(request.url).searchParams.get('timing') === 'words');
    return success(data, traceId);
  } catch (error) {
    const appError = toAppError(error);
    return failure({
      code: appError.code,
      message: appError.message,
      traceId,
      status: appError.status,
      retryable: appError.retryable,
      retryAfterSeconds: appError.retryAfterSeconds
    });
  }
}

export function GET(_: Request, context: Context) {
  return runMusicRequest(_, () => handleGET(_, context));
}
