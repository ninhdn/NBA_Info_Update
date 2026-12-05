import { NewsView } from "@/components/NewsView";
import { ensureBootstrapped, getServerTimestampMs } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function NewsPage() {
  await ensureBootstrapped();
  const repo = getRepo();
  const [wireItems, workers] = await Promise.all([
    repo.getWireItems({ limit: 100 }),
    repo.getAllPipelineHealth(),
  ]);

  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");
  const initialNowMs = getServerTimestampMs();

  return (
    <NewsView
      initialItems={wireItems}
      initialLatencyMs={avgLatencyMs}
      initialSchedulerMode={getSchedulerStatus().mode}
      initialProvider={anyFallback ? "FALLBACK" : "PRIMARY"}
      initialNowMs={initialNowMs}
    />
  );
}
