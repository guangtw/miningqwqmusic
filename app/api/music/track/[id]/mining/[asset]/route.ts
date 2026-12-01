import { miningAudio } from "@/src/lib/music/mining-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string; asset: string }> };

export async function GET(request: Request, context: Context) {
  const { id, asset } = await context.params;
  return miningAudio(request, id, asset);
}

export const HEAD = GET;
