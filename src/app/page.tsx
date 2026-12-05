import { CourtWireShell } from "@/components/CourtWireShell";
import { ensureBootstrapped, getServerTimestampMs } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGame, ingestGameBoxScore } from "@/lib/ingest/boxscore";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function HomePage() {
  await ensureBootstrapped();
  const repo = getRepo();

  const [games, wireItems, workers] = await Promise.all([
    repo.getGames(30),
    repo.getWireItems({ limit: 60 }),
    repo.getAllPipelineHealth(),
  ]);

  const featuredGame =
    games.find((g) => g.status === "LIVE" || g.status === "HALFTIME") ??
    games.find((g) => g.status === "FINAL") ??
    games[0] ??
    null;

  let boxScores = featuredGame ? await repo.getBoxScoresForGame(featuredGame.game_id) : [];
  let plays = featuredGame ? getCachedPlaysForGame(featuredGame.game_id) : [];

  if (featuredGame && featuredGame.status !== "SCHEDULED" && boxScores.length === 0) {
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
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");
  const initialNowMs = getServerTimestampMs();

  return (
    <CourtWireShell
      initialGames={games}
      initialActiveGame={featuredGame}
      initialBoxScores={boxScores}
      initialInjuries={injuries}
      initialPlays={plays.slice(-30).reverse()}
      initialWireItems={wireItems}
      initialLatencyMs={avgLatencyMs}
      initialSchedulerMode={getSchedulerStatus().mode}
      initialProvider={anyFallback ? "FALLBACK" : "PRIMARY"}
      initialNowMs={initialNowMs}
    />
  );
}
