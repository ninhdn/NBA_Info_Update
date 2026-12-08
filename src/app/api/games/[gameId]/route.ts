import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGameAsync, ingestGameBoxScore } from "@/lib/ingest/boxscore";
import { isActiveLiveGame } from "@/lib/orchestrator/scheduler";
import { fetchLiveEdgeGameDetail, fetchLiveEdgeScoreboard } from "@/lib/realtime/live-edge";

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

  const onCloudflare = isCloudflareRuntime();
  if (onCloudflare && game.status === "SCHEDULED") {
    const startTs = Date.parse(game.start_time_utc);
    if (Number.isFinite(startTs) && startTs <= Date.now() + 5 * 60_000) {
      const liveSb = await fetchLiveEdgeScoreboard(repo, [game]).catch(() => null);
      const liveMatch = liveSb?.games.find((g) => g.game_id === game!.game_id);
      if (liveMatch) {
        game = liveMatch;
      }
    }
  }

  let boxScores = await repo.getBoxScoresForGame(gameId);
  let plays = await getCachedPlaysForGameAsync(gameId);

  if (onCloudflare && (isActiveLiveGame(game) || (game.status === "FINAL" && boxScores.length === 0))) {
    const liveDetail = await fetchLiveEdgeGameDetail(game, repo).catch(() => null);
    if (liveDetail) {
      game = liveDetail.game;
      if (liveDetail.boxScores.length > 0) boxScores = liveDetail.boxScores;
      if (liveDetail.plays.length > 0) plays = liveDetail.plays;
    }
  } else if (game.status !== "SCHEDULED" && (boxScores.length === 0 || plays.length === 0)) {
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
