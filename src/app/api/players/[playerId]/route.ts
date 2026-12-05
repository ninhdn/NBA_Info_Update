import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { enrichPlayerProfile } from "@/lib/ingest/boxscore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ playerId: string }> },
) {
  await ensureBootstrapped();
  const { playerId } = await context.params;
  const repo = getRepo();
  const existing = await repo.getPlayerById(playerId);
  if (!existing) {
    return NextResponse.json({ error: "Player not found" }, { status: 404 });
  }

  const player = await enrichPlayerProfile(existing, repo).catch(() => existing);
  const team = player.team_id ? await repo.getTeamById(player.team_id) : null;
  const recentBoxScore = await repo.getRecentBoxScoreForPlayer(player.id);
  const injuries = await repo.getInjuriesForPlayer(player.id);

  return NextResponse.json({
    player,
    team,
    recentBoxScore,
    injuries,
  });
}
