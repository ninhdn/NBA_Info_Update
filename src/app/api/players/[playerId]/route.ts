import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { enrichPlayerProfile } from "@/lib/ingest/boxscore";
import { getTelemetryPolicySnapshot } from "@/lib/ingest/player-telemetry";
import { parseSyntheticLivePlayerId } from "@/lib/realtime/live-edge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ playerId: string }> },
) {
  await ensureBootstrapped();
  const { playerId } = await context.params;
  const repo = getRepo();
  let existing = await repo.getPlayerById(playerId);
  if (!existing && playerId.startsWith("live-")) {
    const parsed = parseSyntheticLivePlayerId(playerId);
    if (parsed?.espnPlayerId != null) {
      existing = await repo.getPlayerByEspnId(parsed.espnPlayerId);
    }
    if (!existing && parsed?.fullName) {
      existing = await repo.findPlayerByName(parsed.fullName, parsed.teamId ?? null);
    }
  }
  if (!existing) {
    return NextResponse.json({ error: "Player not found" }, { status: 404 });
  }

  const player = await enrichPlayerProfile(existing, repo).catch(() => existing);
  const [team, recentBoxScore, injuries, telemetryPolicy] = await Promise.all([
    player.team_id ? repo.getTeamById(player.team_id) : Promise.resolve(null),
    repo.getRecentBoxScoreForPlayer(player.id),
    repo.getInjuriesForPlayer(player.id),
    getTelemetryPolicySnapshot(repo),
  ]);

  return NextResponse.json({
    player,
    team,
    recentBoxScore,
    injuries,
    telemetryPolicy,
  });
}
