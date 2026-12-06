import { getRepo } from "@/lib/db";
import { getFantasyRoundWindow } from "@/lib/fantasy/scoring";
import { getCachedPlaysForGame, ingestGameBoxScore } from "@/lib/ingest/boxscore";
import {
  CURRENT_NBA_SEASON,
  ingestFantasyRound,
  ingestFantasySeason,
} from "@/lib/ingest/fantasy";
import { ingestInjuries } from "@/lib/ingest/injuries-pdf";
import { ingestInsiderWire } from "@/lib/ingest/insider-wire";
import {
  applyFantasySeasonStatsToPlayers,
  loadTelemetrySyncState,
  mergeFinalizedGameIds,
  saveTelemetrySyncState,
} from "@/lib/ingest/player-telemetry";
import { ingestScoreboard } from "@/lib/ingest/scoreboard";
import { ingestStandings } from "@/lib/ingest/standings";
import { ensureSchedulerStarted } from "@/lib/orchestrator/scheduler";

const globalForBootstrap = globalThis as unknown as {
  __courtWireBootstrapPromise?: Promise<void>;
  __courtWireBootstrapped?: boolean;
};

export function getServerTimestampMs(): number {
  return Date.now();
}

export async function ensureBootstrapped(): Promise<void> {
  ensureSchedulerStarted();
  if (globalForBootstrap.__courtWireBootstrapped) return;
  if (globalForBootstrap.__courtWireBootstrapPromise) {
    return globalForBootstrap.__courtWireBootstrapPromise;
  }

  globalForBootstrap.__courtWireBootstrapPromise = (async () => {
    const repo = getRepo();
    const readyMarker = await repo
      .getSyncState<{ ready?: boolean }>("bootstrap:ready")
      .catch(() => null);
    if (readyMarker?.ready) {
      globalForBootstrap.__courtWireBootstrapped = true;
      return;
    }

    const stats = await repo.getDbStats();

    if (stats.games === 0 || stats.box_scores === 0 || stats.wire_items === 0) {
      await Promise.allSettled([
        ingestStandings(repo),
        ingestScoreboard(repo),
        ingestInjuries(repo),
        ingestInsiderWire(repo),
      ]);

      const games = await repo.getGames(15);
      const targets = games
        .filter((g) => g.status === "LIVE" || g.status === "HALFTIME" || g.status === "FINAL")
        .slice(0, 3);
      for (const g of targets) {
        await ingestGameBoxScore(g, repo).catch(() => null);
      }
    } else {
      // Ensure cached plays are warmed for the default featured game
      const games = await repo.getGames(10);
      const featured =
        games.find((g) => g.status === "LIVE" || g.status === "HALFTIME") ??
        games.find((g) => g.status === "FINAL") ??
        games[0];
      if (
        featured &&
        featured.status !== "SCHEDULED" &&
        getCachedPlaysForGame(featured.game_id).length === 0
      ) {
        await ingestGameBoxScore(featured, repo).catch(() => null);
      }
    }

    const curRound = getFantasyRoundWindow(0);
    const [existingLogs, existingSeason] = await Promise.all([
      repo.getFantasyRoundLogs(curRound.round_number).catch(() => []),
      repo.getFantasySeasonStats(CURRENT_NBA_SEASON).catch(() => []),
    ]);
    if (existingLogs.length === 0) {
      await ingestFantasyRound(0, repo).catch(() => null);
    }
    if (existingSeason.length === 0) {
      await ingestFantasySeason(repo).catch(() => null);
    }

    const syncState = await loadTelemetrySyncState(repo);
    if (!syncState.lastSeasonAvgSyncAt) {
      const seasonRows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON).catch(() => []);
      if (seasonRows.length > 0) {
        const nowIso = new Date().toISOString();
        await applyFantasySeasonStatsToPlayers(repo, {
          rows: seasonRows,
          triggerGameId: "bootstrap",
          syncedAt: nowIso,
        }).catch(() => 0);
        const games = await repo.getGames(30).catch(() => []);
        const finalGames = games.filter((g) => g.status === "FINAL");
        await saveTelemetrySyncState(repo, {
          ...syncState,
          finalizedGameIds: mergeFinalizedGameIds(syncState.finalizedGameIds, finalGames),
          lastSeasonAvgSyncAt: nowIso,
          lastSeasonAvgTriggerGameId: "bootstrap",
        }).catch(() => null);
      }
    }

    const finalStats = stats.games > 0 ? stats : await repo.getDbStats().catch(() => stats);
    if (finalStats.games > 0) {
      await repo
        .setSyncState("bootstrap:ready", { ready: true, at: new Date().toISOString() })
        .catch(() => null);
    }

    globalForBootstrap.__courtWireBootstrapped = true;
  })().finally(() => {
    globalForBootstrap.__courtWireBootstrapPromise = undefined;
  });

  return globalForBootstrap.__courtWireBootstrapPromise;
}
