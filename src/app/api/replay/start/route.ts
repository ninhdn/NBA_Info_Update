import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { startReplay } from "@/lib/realtime/replay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  await ensureBootstrapped();
  let gameId: string | undefined;
  try {
    const body = (await request.json()) as { gameId?: string };
    gameId = body.gameId;
  } catch {
    // Optional JSON body
  }
  const result = await startReplay(gameId);
  return NextResponse.json(result);
}
