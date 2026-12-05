import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { readEdgeState, writeEdgeState } from "@/lib/cloudflare/state";
import { getRepo } from "@/lib/db";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import { runSchedulerTick } from "@/lib/orchestrator/scheduler";
import { getRealtimeHub } from "@/lib/realtime/hub";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";
import type { PipelineHealth } from "@/lib/types";

export interface WatchdogWorkerAction {
  worker_name: string;
  previous_provider: string;
  new_provider: string;
  action: "HEALTHY" | "RESTORED_PRIMARY" | "EXTENDED_FALLBACK" | "SWITCHED_TO_FALLBACK";
  note: string;
}

export interface WatchdogReport {
  ranAt: string;
  actions: WatchdogWorkerAction[];
  clearedCacheEntries: number;
  workers: PipelineHealth[];
}

const EVENT_DRIVEN_WORKERS = new Set(["fantasy_season", "player_contracts"]);

const globalForWatchdog = globalThis as unknown as {
  __courtWireLastWatchdog?: WatchdogReport;
  __courtWirePlays?: Map<string, unknown>;
};

async function probePrimaryForWorker(workerName: string): Promise<boolean> {
  try {
    if (workerName === "scoreboard" || workerName === "boxscore") {
      await fetchJsonWithHeaders(
        "https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json",
        { timeoutMs: 4000 },
      );
      return true;
    }
    if (workerName === "standings" || workerName === "fantasy_round" || workerName === "fantasy_season") {
      await fetchJsonWithHeaders(
        workerName === "fantasy_round"
          ? "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard"
          : workerName === "fantasy_season"
            ? "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&page=1&limit=5&sort=offensive.avgPoints:desc"
            : "https://site.api.espn.com/apis/v2/sports/basketball/nba/standings",
        { timeoutMs: 4000 },
      );
      return true;
    }
    if (workerName === "player_contracts") {
      await fetchJsonWithHeaders(
        "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/2/roster",
        { timeoutMs: 4000 },
      );
      return true;
    }
    if (workerName === "insider_wire") {
      await fetchJsonWithHeaders(
        "https://stats.nba.com/js/data/playermovement/NBA_Player_Movement.json",
        { timeoutMs: 4000 },
      );
      return true;
    }
    if (workerName === "injuries_pdf") {
      const res = await fetch(
        "https://official.nba.com/nba-injury-report-2026-27-season/",
        {
          headers: { "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(4000),
        },
      );
      return res.ok;
    }
    return false;
  } catch {
    return false;
  }
}

export function getLastWatchdogReport(): WatchdogReport | null {
  return globalForWatchdog.__courtWireLastWatchdog ?? null;
}

export async function getLastWatchdogReportAsync(): Promise<WatchdogReport | null> {
  if (globalForWatchdog.__courtWireLastWatchdog) {
    return globalForWatchdog.__courtWireLastWatchdog;
  }
  if (isCloudflareRuntime()) {
    const cached = await readEdgeState<WatchdogReport>("watchdog:last");
    if (cached) {
      globalForWatchdog.__courtWireLastWatchdog = cached;
      return cached;
    }
  }
  return null;
}

export async function runWatchdogAudit(): Promise<WatchdogReport> {
  const repo = getRepo();
  const now = Date.now();
  const workers = await repo.getAllPipelineHealth();
  const actions: WatchdogWorkerAction[] = [];

  // Prune oversized play cache if needed
  let clearedCacheEntries = 0;
  if (globalForWatchdog.__courtWirePlays && globalForWatchdog.__courtWirePlays.size > 30) {
    clearedCacheEntries = globalForWatchdog.__courtWirePlays.size;
    globalForWatchdog.__courtWirePlays.clear();
  }

  let needsRecoveryTick = false;

  for (const w of workers) {
    const fallbackExpired =
      w.active_provider === "FALLBACK" &&
      (w.fallback_until === null || Date.parse(w.fallback_until) <= now);
    const staleMs = w.last_success_at ? now - Date.parse(w.last_success_at) : Infinity;

    if (fallbackExpired) {
      const primaryOk = await probePrimaryForWorker(w.worker_name);
      if (primaryOk) {
        await repo.upsertPipelineHealth({
          worker_name: w.worker_name,
          active_provider: "PRIMARY",
          consecutive_failures: 0,
          last_latency_ms: w.last_latency_ms,
          fallback_until: null,
          last_success_at: new Date().toISOString(),
          last_error: null,
        });
        actions.push({
          worker_name: w.worker_name,
          previous_provider: "FALLBACK",
          new_provider: "PRIMARY",
          action: "RESTORED_PRIMARY",
          note: "Primary endpoint probe passed; restored PRIMARY",
        });
      } else {
        await repo.upsertPipelineHealth({
          worker_name: w.worker_name,
          active_provider: "FALLBACK",
          consecutive_failures: w.consecutive_failures,
          last_latency_ms: w.last_latency_ms,
          fallback_until: new Date(now + 15 * 60_000).toISOString(),
          last_success_at: w.last_success_at,
          last_error: "Primary probe failed in watchdog; extended FALLBACK 15m",
        });
        actions.push({
          worker_name: w.worker_name,
          previous_provider: "FALLBACK",
          new_provider: "FALLBACK",
          action: "EXTENDED_FALLBACK",
          note: "Primary still blocked/unhealthy; extended FALLBACK window",
        });
      }
    } else if (
      w.active_provider === "PRIMARY" &&
      (w.consecutive_failures >= 2 ||
        (!EVENT_DRIVEN_WORKERS.has(w.worker_name) && staleMs > 45 * 60_000))
    ) {
      await repo.upsertPipelineHealth({
        worker_name: w.worker_name,
        active_provider: "FALLBACK",
        consecutive_failures: w.consecutive_failures,
        last_latency_ms: w.last_latency_ms,
        fallback_until: new Date(now + 15 * 60_000).toISOString(),
        last_success_at: w.last_success_at,
        last_error: "Worker stale or repeated failures; switched to FALLBACK by watchdog",
      });
      needsRecoveryTick = true;
      actions.push({
        worker_name: w.worker_name,
        previous_provider: "PRIMARY",
        new_provider: "FALLBACK",
        action: "SWITCHED_TO_FALLBACK",
        note: "Stale/failing PRIMARY switched to FALLBACK",
      });
    } else {
      actions.push({
        worker_name: w.worker_name,
        previous_provider: w.active_provider,
        new_provider: w.active_provider,
        action: "HEALTHY",
        note: `OK (${w.last_latency_ms}ms)`,
      });
    }
  }

  if (needsRecoveryTick || workers.length === 0) {
    await runSchedulerTick({ force: true }).catch(() => null);
  }

  const updatedWorkers = await repo.getAllPipelineHealth();
  getRealtimeHub().broadcast({
    type: "health_update",
    workers: updatedWorkers,
    scheduler: getSchedulerStatus(),
  });

  const report: WatchdogReport = {
    ranAt: new Date().toISOString(),
    actions,
    clearedCacheEntries,
    workers: updatedWorkers,
  };
  globalForWatchdog.__courtWireLastWatchdog = report;
  if (isCloudflareRuntime()) {
    await writeEdgeState("watchdog:last", report, 24 * 3600).catch(() => null);
  }
  return report;
}
