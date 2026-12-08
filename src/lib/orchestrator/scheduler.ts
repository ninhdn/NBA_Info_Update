import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { readEdgeState, writeEdgeState } from "@/lib/cloudflare/state";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGame, ingestGameBoxScore } from "@/lib/ingest/boxscore";
import {
  ingestFantasyRound,
  syncBoxScoresToCurrentFantasyRound,
} from "@/lib/ingest/fantasy";
import { ingestInjuries } from "@/lib/ingest/injuries-pdf";
import { ingestInsiderWire } from "@/lib/ingest/insider-wire";
import {
  detectNewlyFinalGames,
  loadTelemetrySyncState,
  syncContractsIfTransferWindow,
  syncPostGameSeasonAverages,
} from "@/lib/ingest/player-telemetry";
import { ingestScoreboard } from "@/lib/ingest/scoreboard";
import { ingestStandings } from "@/lib/ingest/standings";
import { getRealtimeHub } from "@/lib/realtime/hub";
import type { Game, ScheduleMode, SchedulerStatus } from "@/lib/types";

export interface ScheduleEvaluation {
  mode: ScheduleMode;
  liveGameCount: number;
  firstTipoffUtc: string | null;
  scoreboardIntervalMs: number;
  wireIntervalMs: number;
  injuriesIntervalMs: number;
}

export function isActiveLiveGame(
  g: Pick<Game, "status" | "start_time_utc" | "updated_at">,
  nowMs: number = Date.now(),
): boolean {
  if (g.status !== "LIVE" && g.status !== "HALFTIME") return false;
  const startTs = Date.parse(g.start_time_utc);
  const updatedTs = Date.parse(g.updated_at || "0");
  // An NBA game never runs longer than ~6 hours; treat stale ghost LIVE/HALFTIME rows as inactive
  const startStale = Number.isFinite(startTs) && nowMs - startTs > 12 * 3600_000;
  const updateStale =
    Number.isFinite(updatedTs) && updatedTs > 0 && nowMs - updatedTs > 6 * 3600_000;
  return !(startStale && updateStale);
}

export function computeScheduleMode(
  games: Pick<Game, "status" | "start_time_utc" | "updated_at" | "game_date">[],
  nowUtc: Date = new Date(),
): ScheduleEvaluation {
  const nowMs = nowUtc.getTime();
  const liveGames = games.filter((g) => isActiveLiveGame(g, nowMs));

  if (liveGames.length > 0) {
    return {
      mode: "LIVE_WINDOW",
      liveGameCount: liveGames.length,
      firstTipoffUtc: null,
      scoreboardIntervalMs: 15_000,
      wireIntervalMs: 60_000,
      injuriesIntervalMs: 120_000,
    };
  }

  const upcoming = games
    .filter((g) => g.status === "SCHEDULED")
    .map((g) => ({ game: g, ts: Date.parse(g.start_time_utc) }))
    // Keep recently-due SCHEDULED games (up to 3h past tipoff) in warmup so late tipoffs never drop to 30m IDLE
    .filter((x) => Number.isFinite(x.ts) && x.ts >= nowMs - 3 * 3600_000)
    .sort((a, b) => a.ts - b.ts);

  const firstTipoff = upcoming[0] ?? null;
  if (firstTipoff && firstTipoff.ts - nowMs <= 30 * 60_000) {
    return {
      mode: "PREGAME_WARMUP",
      liveGameCount: 0,
      firstTipoffUtc: firstTipoff.game.start_time_utc,
      scoreboardIntervalMs: 60_000,
      wireIntervalMs: 60_000,
      injuriesIntervalMs: 60_000,
    };
  }

  const latestDate = games
    .map((g) => g.game_date)
    .sort()
    .pop();
  const latestSlate = latestDate ? games.filter((g) => g.game_date === latestDate) : [];
  if (
    latestSlate.length > 0 &&
    latestSlate.every((g) => g.status === "FINAL")
  ) {
    const latestUpdate = Math.max(
      ...latestSlate.map((g) => Date.parse(g.updated_at || "0")).filter(Number.isFinite),
    );
    if (latestUpdate > 0 && nowMs - latestUpdate <= 30 * 60_000) {
      return {
        mode: "COOLDOWN_FINAL",
        liveGameCount: 0,
        firstTipoffUtc: firstTipoff ? firstTipoff.game.start_time_utc : null,
        scoreboardIntervalMs: 300_000,
        wireIntervalMs: 120_000,
        injuriesIntervalMs: 300_000,
      };
    }
  }

  return {
    mode: "IDLE_WINDOW",
    liveGameCount: 0,
    firstTipoffUtc: firstTipoff ? firstTipoff.game.start_time_utc : null,
    scoreboardIntervalMs: 30 * 60_000,
    wireIntervalMs: 2 * 60_000,
    injuriesIntervalMs: 10 * 60_000,
  };
}

interface SchedulerState {
  running: boolean;
  timer: ReturnType<typeof setInterval> | null;
  tickInFlight: boolean;
  lastScoreboardAt: number;
  lastInjuriesAt: number;
  lastWireAt: number;
  lastStandingsAt: number;
  lastFantasyAt: number;
  lastTickAt: string | null;
  lastEvaluation: ScheduleEvaluation;
}

const globalForScheduler = globalThis as unknown as {
  __courtWireScheduler?: SchedulerState;
};

function getState(): SchedulerState {
  if (!globalForScheduler.__courtWireScheduler) {
    globalForScheduler.__courtWireScheduler = {
      running: false,
      timer: null,
      tickInFlight: false,
      lastScoreboardAt: 0,
      lastInjuriesAt: 0,
      lastWireAt: 0,
      lastStandingsAt: 0,
      lastFantasyAt: 0,
      lastTickAt: null,
      lastEvaluation: {
        mode: "IDLE_WINDOW",
        liveGameCount: 0,
        firstTipoffUtc: null,
        scoreboardIntervalMs: 30 * 60_000,
        wireIntervalMs: 2 * 60_000,
        injuriesIntervalMs: 10 * 60_000,
      },
    };
  }
  return globalForScheduler.__courtWireScheduler;
}

interface PersistedSchedulerMeta {
  lastScoreboardAt: number;
  lastInjuriesAt: number;
  lastWireAt: number;
  lastStandingsAt: number;
  lastFantasyAt: number;
  lastTickAt: string | null;
  lastEvaluation: ScheduleEvaluation;
}

export async function runSchedulerTick(options?: {
  force?: boolean;
  forceContracts?: boolean;
  forceAverages?: boolean;
}): Promise<{
  evaluation: ScheduleEvaluation;
  ranWorkers: string[];
}> {
  const state = getState();
  if (state.tickInFlight) {
    return { evaluation: state.lastEvaluation, ranWorkers: [] };
  }

  state.tickInFlight = true;
  const ranWorkers: string[] = [];
  const repo = getRepo();
  const hub = getRealtimeHub();
  const onCloudflare = isCloudflareRuntime();

  try {
    const force = Boolean(options?.force);
    const now = Date.now();
    const jitterMs = onCloudflare ? 10_000 : 1_500;
    const isDue = (lastAt: number, intervalMs: number): boolean =>
      force || lastAt === 0 || now - lastAt >= Math.max(0, intervalMs - jitterMs);

    if (onCloudflare) {
      const saved = await readEdgeState<PersistedSchedulerMeta>("scheduler:state");
      if (saved) {
        state.lastScoreboardAt = saved.lastScoreboardAt ?? state.lastScoreboardAt;
        state.lastInjuriesAt = saved.lastInjuriesAt ?? state.lastInjuriesAt;
        state.lastWireAt = saved.lastWireAt ?? state.lastWireAt;
        state.lastStandingsAt = saved.lastStandingsAt ?? state.lastStandingsAt;
        state.lastFantasyAt = saved.lastFantasyAt ?? state.lastFantasyAt;
        state.lastTickAt = saved.lastTickAt ?? state.lastTickAt;
        if (saved.lastEvaluation) {
          state.lastEvaluation = saved.lastEvaluation;
        }

        // Ultra-cheap IDLE fast-exit on Cloudflare: 1 D1 row read, 0 writes, <0.5ms CPU
        if (
          !force &&
          !options?.forceContracts &&
          !options?.forceAverages &&
          saved.lastEvaluation?.mode === "IDLE_WINDOW"
        ) {
          const tipoffTs = saved.lastEvaluation.firstTipoffUtc
            ? Date.parse(saved.lastEvaluation.firstTipoffUtc)
            : NaN;
          const approachingTipoff =
            Number.isFinite(tipoffTs) && tipoffTs - now <= 35 * 60_000;
          const anyIdleDue =
            approachingTipoff ||
            isDue(state.lastScoreboardAt, saved.lastEvaluation.scoreboardIntervalMs) ||
            isDue(state.lastStandingsAt, 60 * 60_000) ||
            isDue(state.lastInjuriesAt, 30 * 60_000) ||
            isDue(state.lastWireAt, 10 * 60_000) ||
            isDue(state.lastFantasyAt, 30 * 60_000);
          if (!anyIdleDue) {
            return { evaluation: state.lastEvaluation, ranWorkers: [] };
          }
        }
      }
    }

    const existingGames = await repo.getGames(30);
    const syncState = await loadTelemetrySyncState(repo);
    const evaluation = computeScheduleMode(existingGames, new Date());
    state.lastEvaluation = evaluation;

    const effectiveScoreboardInterval = onCloudflare
      ? evaluation.mode === "LIVE_WINDOW"
        ? 60_000
        : evaluation.mode === "PREGAME_WARMUP"
          ? 2 * 60_000
          : evaluation.scoreboardIntervalMs
      : evaluation.scoreboardIntervalMs;
    const effectiveStandingsInterval = onCloudflare ? 60 * 60_000 : 30 * 60_000;
    const effectiveInjuriesInterval = onCloudflare
      ? evaluation.mode === "PREGAME_WARMUP"
        ? 10 * 60_000
        : evaluation.mode === "LIVE_WINDOW"
          ? 15 * 60_000
          : 30 * 60_000
      : evaluation.injuriesIntervalMs;
    const effectiveWireInterval = onCloudflare
      ? evaluation.mode === "LIVE_WINDOW"
        ? 5 * 60_000
        : 10 * 60_000
      : evaluation.wireIntervalMs;
    const fantasyInterval = onCloudflare
      ? evaluation.mode === "LIVE_WINDOW"
        ? 5 * 60_000
        : 30 * 60_000
      : evaluation.mode === "LIVE_WINDOW"
        ? 60_000
        : 5 * 60_000;

    const otherHeavyWorkDue =
      isDue(state.lastInjuriesAt, effectiveInjuriesInterval) ||
      isDue(state.lastWireAt, effectiveWireInterval) ||
      isDue(state.lastFantasyAt, fantasyInterval);

    // 1. Scoreboard + Live BoxScores
    if (isDue(state.lastScoreboardAt, effectiveScoreboardInterval)) {
      state.lastScoreboardAt = now;
      ranWorkers.push("scoreboard");
      const sb = await ingestScoreboard(repo, { existingGames });
      const sbIds = new Set(sb.games.map((g) => g.game_id));
      const activeOrRecent = sb.games.filter(
        (g) => g.status === "LIVE" || g.status === "HALFTIME",
      );
      const newlyFinalInSb = detectNewlyFinalGames(sb.games, syncState.finalizedGameIds);
      // Self-heal stale ghost LIVE/HALFTIME games from prior slates that fell off today's scoreboard
      const staleGhostLive = existingGames
        .filter((g) => {
          if (g.status !== "LIVE" && g.status !== "HALFTIME") return false;
          if (sbIds.has(g.game_id)) return false;
          const startTs = Date.parse(g.start_time_utc);
          return Number.isFinite(startTs) && now - startTs > 5 * 3600_000;
        })
        .slice(0, 2);

      const boxTargetMap = new Map<string, Game>();
      for (const g of newlyFinalInSb) boxTargetMap.set(g.game_id, g);
      for (const g of activeOrRecent) boxTargetMap.set(g.game_id, g);
      for (const g of staleGhostLive) boxTargetMap.set(g.game_id, g);

      let toFetchBox = Array.from(boxTargetMap.values());
      if (onCloudflare && toFetchBox.length > 0) {
        const existingUpdatedMap = new Map(existingGames.map((g) => [g.game_id, g.updated_at]));
        const staleGhostIds = new Set(staleGhostLive.map((g) => g.game_id));
        const priorityRank = (g: Game): number => {
          if (newlyFinalInSb.some((nf) => nf.game_id === g.game_id) || staleGhostIds.has(g.game_id)) {
            return 0;
          }
          if (g.status === "LIVE") return 1;
          if (g.status === "HALFTIME") return 2;
          return 3;
        };
        toFetchBox.sort((a, b) => {
          const pr = priorityRank(a) - priorityRank(b);
          if (pr !== 0) return pr;
          const ua = existingUpdatedMap.get(a.game_id) ?? "";
          const ub = existingUpdatedMap.get(b.game_id) ?? "";
          return ua < ub ? -1 : ua > ub ? 1 : 0;
        });
        const maxBoxPerTick = otherHeavyWorkDue ? 2 : 3;
        toFetchBox = toFetchBox.slice(0, maxBoxPerTick);
      }

      const needBroadcast = !onCloudflare || hub.subscriberCount > 0;
      const gamesWithTeams = needBroadcast && toFetchBox.length > 0 ? await repo.getGames(30) : [];
      const prefetchedPlayers = toFetchBox.length > 0 ? await repo.getAllPlayers() : undefined;

      for (const g of toFetchBox) {
        try {
          const box = await ingestGameBoxScore(g, repo, {
            prefetchedPlayers,
            skipReturnFetch: !needBroadcast,
          });
          ranWorkers.push(`boxscore:${g.game_id}`);
          if (!onCloudflare) {
            await syncBoxScoresToCurrentFantasyRound(g, box.boxScores, repo).catch(() => null);
          }
          if (needBroadcast) {
            const fullGame = gamesWithTeams.find((gt) => gt.game_id === g.game_id);
            if (fullGame) {
              hub.broadcast({
                type: "game_update",
                game: (await repo.getGameById(g.game_id)) ?? fullGame,
                plays: getCachedPlaysForGame(g.game_id).slice(-25),
                source: "live",
              });
            }
            hub.broadcast({
              type: "boxscore_update",
              gameId: g.game_id,
              rows: box.boxScores,
              source: "live",
            });
          }
        } catch {
          // Recorded in pipeline_health by circuit breaker
        }
      }
    }

    // 2. Standings (every 30m/60m, or every 15m during COOLDOWN_FINAL)
    const cooldownStandingsInterval =
      evaluation.mode === "COOLDOWN_FINAL" ? 15 * 60_000 : effectiveStandingsInterval;
    if (isDue(state.lastStandingsAt, cooldownStandingsInterval)) {
      state.lastStandingsAt = now;
      ranWorkers.push("standings");
      await ingestStandings(repo).catch(() => null);
    }

    // 3. Injuries PDF
    if (isDue(state.lastInjuriesAt, effectiveInjuriesInterval)) {
      state.lastInjuriesAt = now;
      ranWorkers.push("injuries_pdf");
      await ingestInjuries(repo).catch(() => null);
    }

    // 4. Insider Wire
    if (isDue(state.lastWireAt, effectiveWireInterval)) {
      state.lastWireAt = now;
      ranWorkers.push("insider_wire");
      const wireRes = await ingestInsiderWire(repo).catch(() => null);
      if (wireRes && wireRes.created > 0) {
        for (const item of wireRes.items.slice(0, Math.min(3, wireRes.created))) {
          hub.broadcast({
            type: "wire_item",
            item,
            source: "live",
          });
        }
      }
    }

    // 5. Fantasy Weekly Round Sync
    if (isDue(state.lastFantasyAt, fantasyInterval)) {
      state.lastFantasyAt = now;
      ranWorkers.push("fantasy_round");
      await ingestFantasyRound(0, repo, { force }).catch(() => null);
    }

    // 5b. Season Averages: strictly updated once after a game becomes FINAL (never live mid-game)
    const updatedGames = ranWorkers.includes("scoreboard")
      ? await repo.getGames(30)
      : existingGames;
    const avgRes = await syncPostGameSeasonAverages(repo, {
      games: updatedGames,
      force: Boolean(options?.force || options?.forceAverages),
      syncIfEmpty: true,
    }).catch(() => null);
    if (avgRes?.synced) {
      ranWorkers.push("season_averages_postgame");
    }

    // 6. Player Contracts & Salaries: only during NBA transfer windows (or one-time initial seed)
    const contractRes = await syncContractsIfTransferWindow(repo, {
      force: Boolean(options?.forceContracts),
      maxTeamsPerRun: onCloudflare ? 10 : 30,
    }).catch(() => null);
    if (contractRes?.synced) {
      ranWorkers.push("player_contracts");
    }

    state.lastEvaluation = computeScheduleMode(updatedGames, new Date());
    state.lastTickAt = new Date().toISOString();

    if (onCloudflare && ranWorkers.length > 0) {
      await writeEdgeState<PersistedSchedulerMeta>("scheduler:state", {
        lastScoreboardAt: state.lastScoreboardAt,
        lastInjuriesAt: state.lastInjuriesAt,
        lastWireAt: state.lastWireAt,
        lastStandingsAt: state.lastStandingsAt,
        lastFantasyAt: state.lastFantasyAt,
        lastTickAt: state.lastTickAt,
        lastEvaluation: state.lastEvaluation,
      });
      await writeEdgeState("live:version", {
        updatedAt: state.lastTickAt,
        ranWorkers,
      });
    }

    if (!onCloudflare || hub.subscriberCount > 0) {
      hub.broadcast({
        type: "health_update",
        workers: await repo.getAllPipelineHealth(),
        scheduler: getSchedulerStatus(),
      });
    }

    return { evaluation: state.lastEvaluation, ranWorkers };
  } finally {
    state.tickInFlight = false;
  }
}

export function ensureSchedulerStarted(): SchedulerStatus {
  const state = getState();
  if (isCloudflareRuntime()) {
    state.running = true;
    return getSchedulerStatus();
  }
  if (!state.running) {
    state.running = true;
    state.timer = setInterval(() => {
      void runSchedulerTick();
    }, 15_000);
    if (typeof state.timer.unref === "function") {
      state.timer.unref();
    }
  }
  return getSchedulerStatus();
}

export function getSchedulerStatus(): SchedulerStatus {
  const state = getState();
  return {
    mode: state.lastEvaluation.mode,
    liveGameCount: state.lastEvaluation.liveGameCount,
    firstTipoffUtc: state.lastEvaluation.firstTipoffUtc,
    scoreboardIntervalMs: state.lastEvaluation.scoreboardIntervalMs,
    wireIntervalMs: state.lastEvaluation.wireIntervalMs,
    injuriesIntervalMs: state.lastEvaluation.injuriesIntervalMs,
    lastTickAt: state.lastTickAt,
    running: state.running,
  };
}

export async function getSchedulerStatusAsync(
  games?: Pick<Game, "status" | "start_time_utc" | "updated_at" | "game_date">[],
): Promise<SchedulerStatus> {
  const state = getState();
  if (isCloudflareRuntime()) {
    const saved = await readEdgeState<PersistedSchedulerMeta>("scheduler:state").catch(() => null);
    if (saved?.lastEvaluation) {
      state.lastEvaluation = saved.lastEvaluation;
      state.lastTickAt = saved.lastTickAt ?? state.lastTickAt;
    }
  }
  if (games && games.length > 0) {
    state.lastEvaluation = computeScheduleMode(games, new Date());
  }
  return getSchedulerStatus();
}
