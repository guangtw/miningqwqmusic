import { failure, success } from '@/src/lib/api-response';
import { getClientDownloads } from '@/src/lib/client-downloads';
import { createTraceId } from '@/src/lib/trace';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, context: { params: Promise<{ platform: string }> }) {
  const { platform } = await context.params;
  const release = getClientDownloads().platforms.find(entry => entry.platform === platform);
  const traceId = createTraceId();
  const response = release ? success(release, traceId) :
    failure({ code: 4041, message: '没有该平台的安装包', traceId, status: 404 });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
