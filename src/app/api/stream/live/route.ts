import { getRepo } from "@/lib/db";
import { ensureSchedulerStarted, getSchedulerStatus } from "@/lib/orchestrator/scheduler";
import { getRealtimeHub } from "@/lib/realtime/hub";
import { getReplayState } from "@/lib/realtime/replay";
import type { LiveStreamEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function buildHeartbeat(): Promise<LiveStreamEvent> {
  const repo = getRepo();
  const workers = await repo.getAllPipelineHealth();
  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");

  return {
    type: "heartbeat",
    timestamp: new Date().toISOString(),
    latencyMs: avgLatencyMs,
    schedulerMode: getSchedulerStatus().mode,
    activeProvider: anyFallback ? "FALLBACK" : "PRIMARY",
    replayActive: getReplayState().active,
  };
}

export async function GET(request: Request) {
  ensureSchedulerStarted();
  const encoder = new TextEncoder();
  const hub = getRealtimeHub();

  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;

      const send = (event: LiveStreamEvent) => {
        if (closed) return;
        try {
          const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
          controller.enqueue(encoder.encode(payload));
        } catch {
          doCleanup();
        }
      };

      const unsubscribe = hub.subscribe(send);

      const timer = setInterval(() => {
        void buildHeartbeat().then(send);
      }, 10_000);

      const doCleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      };

      cleanup = doCleanup;
      request.signal.addEventListener("abort", doCleanup, { once: true });

      // Send initial heartbeat immediately
      void buildHeartbeat().then(send);
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
