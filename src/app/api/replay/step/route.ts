import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { stepReplay } from "@/lib/realtime/replay";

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
  const result = await stepReplay(gameId);
  return NextResponse.json({
    ok: true,
    tickCount: result.tickCount,
    gameId: result.game.game_id,
    awayScore: result.game.away_score,
    homeScore: result.game.home_score,
    gameClock: result.game.game_clock,
    isClutch: result.game.is_clutch,
  });
}
