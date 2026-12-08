import { CourtWireShell } from "@/components/CourtWireShell";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGameAsync, ingestGameBoxScore } from "@/lib/ingest/boxscore";
import { computeScheduleMode, isActiveLiveGame } from "@/lib/orchestrator/scheduler";
import { fetchLiveEdgeGameDetail, fetchLiveEdgeScoreboard } from "@/lib/realtime/live-edge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function HomePage() {
  await ensureBootstrapped();
  const repo = getRepo();
  const onCloudflare = isCloudflareRuntime();

  const [dbGames, workers] = await Promise.all([
    repo.getGames(30),
    repo.getAllPipelineHealth(),
  ]);

  let games = dbGames;
  let liveLatencyOverride: number | null = null;
  let liveProviderOverride: "PRIMARY" | "FALLBACK" | null = null;

  const initialEval = computeScheduleMode(dbGames, new Date());
  if (
    onCloudflare &&
    (initialEval.mode === "LIVE_WINDOW" || initialEval.mode === "PREGAME_WARMUP")
  ) {
    const liveSb = await fetchLiveEdgeScoreboard(repo, dbGames).catch(() => null);
    if (liveSb) {
      games = liveSb.games;
      liveLatencyOverride = liveSb.latencyMs;
      liveProviderOverride = liveSb.provider;
    }
  }

  const effectiveEval = computeScheduleMode(games, new Date());

  let featuredGame =
    games.find((g) => isActiveLiveGame(g)) ??
    games.find((g) => g.status === "FINAL") ??
    games[0] ??
    null;

  let boxScores = featuredGame ? await repo.getBoxScoresForGame(featuredGame.game_id) : [];
  let plays = featuredGame ? await getCachedPlaysForGameAsync(featuredGame.game_id) : [];

  if (onCloudflare && featuredGame && isActiveLiveGame(featuredGame)) {
    const liveDetail = await fetchLiveEdgeGameDetail(featuredGame, repo).catch(() => null);
    if (liveDetail) {
      featuredGame = liveDetail.game;
      games = games.map((g) => (g.game_id === liveDetail.game.game_id ? liveDetail.game : g));
      if (liveDetail.boxScores.length > 0) boxScores = liveDetail.boxScores;
      if (liveDetail.plays.length > 0) plays = liveDetail.plays;
      liveLatencyOverride = liveDetail.latencyMs;
      liveProviderOverride = liveDetail.provider;
    }
  } else if (featuredGame && featuredGame.status !== "SCHEDULED" && boxScores.length === 0) {
    const res = await ingestGameBoxScore(featuredGame, repo).catch(() => null);
    if (res) {
      boxScores = res.boxScores;
      plays = res.plays;
    }
  }

  const injuries = featuredGame
    ? await repo.getInjuriesForMatchup(featuredGame.away_team_id, featuredGame.home_team_id)
    : [];

  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    liveLatencyOverride && liveLatencyOverride > 0
      ? Math.round(liveLatencyOverride)
      : latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");

  return (
    <CourtWireShell
      initialGames={games}
      initialActiveGame={featuredGame}
      initialBoxScores={boxScores}
      initialInjuries={injuries}
      initialPlays={plays.slice(-30).reverse()}
      initialLatencyMs={avgLatencyMs}
      initialSchedulerMode={effectiveEval.mode}
      initialProvider={liveProviderOverride ?? (anyFallback ? "FALLBACK" : "PRIMARY")}
    />
  );
}
