import { miningSource } from "@/src/lib/music/mining-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return miningSource(request, (await context.params).id, new URL(request.url).searchParams.get("eq"));
}
