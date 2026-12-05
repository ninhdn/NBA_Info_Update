import { InjuriesView } from "@/components/InjuriesView";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getLatestInjuryPdfUrl } from "@/lib/ingest/injuries-pdf";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function InjuriesPage() {
  await ensureBootstrapped();
  const repo = getRepo();
  const [injuries, workers] = await Promise.all([
    repo.getInjuries({ limit: 500 }),
    repo.getAllPipelineHealth(),
  ]);

  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");

  return (
    <InjuriesView
      injuries={injuries}
      pdfUrl={getLatestInjuryPdfUrl()}
      latencyMs={avgLatencyMs}
      schedulerMode={getSchedulerStatus().mode}
      activeProvider={anyFallback ? "FALLBACK" : "PRIMARY"}
    />
  );
}
