import { FantasyView } from "@/components/FantasyView";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { buildFantasyRoundPayload, buildFantasySeasonPayload } from "@/lib/ingest/fantasy";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function FantasyPage() {
  await ensureBootstrapped();
  const repo = getRepo();
  const [payload, seasonPayload, workers] = await Promise.all([
    buildFantasyRoundPayload(0, { repo }),
    buildFantasySeasonPayload({ repo }),
    repo.getAllPipelineHealth(),
  ]);

  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : payload.latency_ms || 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");

  return (
    <FantasyView
      initialData={payload}
      initialSeasonData={seasonPayload}
      initialLatencyMs={avgLatencyMs}
      initialSchedulerMode={getSchedulerStatus().mode}
      initialProvider={anyFallback ? "FALLBACK" : "PRIMARY"}
    />
  );
}
