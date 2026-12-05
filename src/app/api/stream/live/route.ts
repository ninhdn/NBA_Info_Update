import { isCloudflareRuntime } from "@/lib/cloudflare/env";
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
  const onCloudflare = isCloudflareRuntime();

  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const startedAt = Date.now();
      let lastSeenGameUpdatedAt = "";
      let lastSeenWirePublishedAt = "";

      const sendRaw = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          doCleanup();
        }
      };

      const send = (event: LiveStreamEvent) => {
        sendRaw(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };

      const unsubscribe = hub.subscribe(send);

      const pollCloudflareChanges = async () => {
        if (closed) return;
        try {
          const repo = getRepo();
          const [games, wire] = await Promise.all([
            repo.getGames(15),
            repo.getWireItems({ limit: 5 }),
          ]);

          const newestGame = games.reduce((max, g) => (g.updated_at > max ? g.updated_at : max), "");
          if (lastSeenGameUpdatedAt && newestGame > lastSeenGameUpdatedAt) {
            const changed = games.filter((g) => g.updated_at > lastSeenGameUpdatedAt).slice(0, 3);
            for (const g of changed) {
              send({ type: "game_update", game: g, source: "live" });
            }
          }
          if (newestGame) lastSeenGameUpdatedAt = newestGame;

          const newestWire = wire[0]?.published_at ?? "";
          if (lastSeenWirePublishedAt && newestWire > lastSeenWirePublishedAt) {
            const fresh = wire.filter((w) => w.published_at > lastSeenWirePublishedAt).slice(0, 3);
            for (const item of fresh) {
              send({ type: "wire_item", item, source: "live" });
            }
          }
          if (newestWire) lastSeenWirePublishedAt = newestWire;
        } catch {
          // Best-effort change polling
        }
      };

      const intervalMs = onCloudflare ? 5_000 : 10_000;
      const timer = setInterval(() => {
        if (onCloudflare && Date.now() - startedAt >= 50_000) {
          doCleanup();
          return;
        }
        void buildHeartbeat().then(send);
        if (onCloudflare) {
          void pollCloudflareChanges();
        }
      }, intervalMs);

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

      if (onCloudflare) {
        sendRaw("retry: 3000\n\n");
        void pollCloudflareChanges();
      }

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
