import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";
import { getRealtimeHub } from "@/lib/realtime/hub";
import { getReplayState } from "@/lib/realtime/replay";
import { getLastWatchdogReport } from "@/lib/watchdog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CORE_WORKERS = [
  "scoreboard",
  "boxscore",
  "injuries_pdf",
  "insider_wire",
  "standings",
  "fantasy_round",
  "fantasy_season",
];

export async function GET() {
  await ensureBootstrapped();
  const repo = getRepo();
  const [workers, stats] = await Promise.all([
    repo.getAllPipelineHealth(),
    repo.getDbStats(),
  ]);

  const workerMap = new Map(workers.map((w) => [w.worker_name, w]));
  const detailedWorkers = CORE_WORKERS.map((name) => {
    const w = workerMap.get(name);
    return (
      w ?? {
        worker_name: name,
        active_provider: "PRIMARY" as const,
        consecutive_failures: 0,
        last_latency_ms: 0,
        fallback_until: null,
        last_success_at: null,
        last_error: null,
      }
    );
  });

  const latencies = detailedWorkers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0;

  return NextResponse.json({
    status: "OK",
    timestamp: new Date().toISOString(),
    dbAdapter: repo.adapterName,
    scheduler: getSchedulerStatus(),
    replay: getReplayState(),
    sseSubscribers: getRealtimeHub().subscriberCount,
    avgLatencyMs,
    counts: stats,
    workers: detailedWorkers,
    watchdog: getLastWatchdogReport(),
  });
}
