import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGameAsync, ingestGameBoxScore } from "@/lib/ingest/boxscore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ gameId: string }> },
) {
  await ensureBootstrapped();
  const { gameId } = await context.params;
  const repo = getRepo();
  let game = await repo.getGameById(gameId);
  if (!game) {
    return NextResponse.json({ error: "Game not found" }, { status: 404 });
  }

  let boxScores = await repo.getBoxScoresForGame(gameId);
  let plays = await getCachedPlaysForGameAsync(gameId);

  if (game.status !== "SCHEDULED" && (boxScores.length === 0 || plays.length === 0)) {
    const ingested = await ingestGameBoxScore(game, repo).catch(() => null);
    if (ingested) {
      boxScores = ingested.boxScores;
      plays = ingested.plays;
      game = (await repo.getGameById(gameId)) ?? game;
    }
  }

  const injuries = await repo.getInjuriesForMatchup(game.away_team_id, game.home_team_id);

  return NextResponse.json({
    game,
    boxScores,
    injuries,
    plays: plays.slice(-30).reverse(),
  });
}
