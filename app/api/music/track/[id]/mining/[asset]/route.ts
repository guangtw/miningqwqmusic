import { releaseSessionMining } from "@/src/lib/music/session-mining";
import { miningAudio } from "@/src/lib/music/mining-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string; asset: string }> };

export async function GET(request: Request, context: Context) {
  const { id, asset } = await context.params;
  return miningAudio(request, id, asset);
}

export const HEAD = GET;

export async function DELETE(request: Request, context: Context) {
  const { id, asset } = await context.params;
  const key = /^session-([0-9a-f]{64})\.flac$/.exec(asset)?.[1];
  if (key) await releaseSessionMining(request, id, key).catch(() => {});
  return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
}
