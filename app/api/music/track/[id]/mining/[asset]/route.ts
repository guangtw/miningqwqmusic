import { releaseSessionMining, sessionGains, updateMiningPlayback, warmNextMining } from "@/src/lib/music/session-mining";
import { toPlayUnblockMode } from "@/src/lib/music-playback-auth";
import { miningAudio } from "@/src/lib/music/mining-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string; asset: string }> };

export async function GET(request: Request, context: Context) {
  const { id, asset } = await context.params;
  const key = /^session-([0-9a-f]{64})\.gains$/.exec(asset)?.[1];
  if (key) {
    const headers = { "Cache-Control": "private, no-store" };
    const start = new URL(request.url).searchParams.get("start");
    if (!start || !/^\d{1,5}$/.test(start)) return new Response(null, { status: 400, headers });
    try {
      return Response.json(await sessionGains(request, id, key, Number(start)), { headers });
    } catch {
      return new Response(null, { status: 404, headers });
    }
  }
  return miningAudio(request, id, asset);
}

export const HEAD = GET;

export async function POST(request: Request, context: Context) {
  const { id, asset } = await context.params;
  const key = /^session-([0-9a-f]{64})\.flac$/.exec(asset)?.[1];
  const params = new URL(request.url).searchParams;
  const mode = toPlayUnblockMode(params.get("unblockMode"));
  const activity = params.get("activity");
  const position = params.get("ms") ?? "";
  const order = params.get("order") ?? "";
  if (key && (activity === "pause" || activity === "resume") && /^\d{1,7}$/.test(position) && /^[1-9]\d{0,9}$/.test(order))
    await updateMiningPlayback(request, id, key, activity === "pause", Number(position), Number(order)).catch(() => {});
  else if (key && mode) await warmNextMining(request, id, key, params.get("next") ?? "", mode).catch(() => {});
  return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
}

export async function DELETE(request: Request, context: Context) {
  const { id, asset } = await context.params;
  const key = /^session-([0-9a-f]{64})\.flac$/.exec(asset)?.[1];
  if (key) await releaseSessionMining(request, id, key).catch(() => {});
  return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
}
