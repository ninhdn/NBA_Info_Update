import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { readEdgeState } from "@/lib/cloudflare/state";
import { getRepo } from "@/lib/db";
import {
  computeScheduleMode,
  ensureSchedulerStarted,
  getSchedulerStatus,
  isActiveLiveGame,
} from "@/lib/orchestrator/scheduler";
import { getRealtimeHub } from "@/lib/realtime/hub";
import {
  buildGameSignature,
  fetchLiveEdgeGameDetail,
  fetchLiveEdgeScoreboard,
  getCachedDbGames,
  getCachedHealthList,
} from "@/lib/realtime/live-edge";
import { getReplayState } from "@/lib/realtime/replay";
import type { GameWithTeams, LiveStreamEvent, ProviderMode, ScheduleMode } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type HeartbeatEvent = Extract<LiveStreamEvent, { type: "heartbeat" }>;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function parseLastEventCursor(raw: string | null): {
  wireTs: string;
  detailHash: string;
  sbHash: string;
} {
  if (!raw) return { wireTs: "", detailHash: "", sbHash: "" };
  const params = new URLSearchParams(raw);
  return {
    wireTs: params.get("w") ?? "",
    detailHash: params.get("d") ?? "",
    sbHash: params.get("s") ?? "",
  };
}

function formatEventCursor(wireTs: string, detailHash: string, sbHash: string): string {
  const parts: string[] = [];
  if (wireTs) parts.push(`w=${encodeURIComponent(wireTs)}`);
  if (detailHash) parts.push(`d=${detailHash}`);
  if (sbHash) parts.push(`s=${sbHash}`);
  return parts.join("&");
}

async function buildHeartbeat(overrides?: {
  latencyMs?: number;
  schedulerMode?: ScheduleMode;
  activeProvider?: ProviderMode;
  useCachedHealth?: boolean;
}): Promise<HeartbeatEvent> {
  const repo = getRepo();
  const workers = overrides?.useCachedHealth
    ? await getCachedHealthList(repo)
    : await repo.getAllPipelineHealth();
  const latencies = workers.map((w) => w.last_latency_ms).filter((n) => n > 0);
  const avgLatencyMs =
    overrides?.latencyMs && overrides.latencyMs > 0
      ? Math.round(overrides.latencyMs)
      : latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 42;
  const anyFallback = workers.some((w) => w.active_provider === "FALLBACK");

  return {
    type: "heartbeat",
    timestamp: new Date().toISOString(),
    latencyMs: avgLatencyMs,
    schedulerMode: overrides?.schedulerMode ?? getSchedulerStatus().mode,
    activeProvider: overrides?.activeProvider ?? (anyFallback ? "FALLBACK" : "PRIMARY"),
    replayActive: getReplayState().active,
  };
}

export async function GET(request: Request) {
  ensureSchedulerStarted();
  const encoder = new TextEncoder();
  const hub = getRealtimeHub();
  const onCloudflare = isCloudflareRuntime();
  const url = new URL(request.url);
  const requestedGameId = url.searchParams.get("gameId")?.trim() || null;
  const scope = url.searchParams.get("scope")?.trim() || "matchup";
  const wireOnlyScope = scope === "wire";
  const initialCursor = parseLastEventCursor(request.headers.get("last-event-id"));
  const hasResumeCursor = Boolean(
    initialCursor.wireTs || initialCursor.detailHash || initialCursor.sbHash,
  );

  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const startedAt = Date.now();
      let lastSeenGameUpdatedAt = "";
      let lastSeenWirePublishedAt = initialCursor.wireTs;
      let lastSeenLiveVersion = "";
      let cachedHeartbeat: HeartbeatEvent | null = null;
      let timer: ReturnType<typeof setInterval> | null = null;

      // Live edge tracking (zero D1 writes on Cloudflare)
      let baseGames: GameWithTeams[] = [];
      let liveFastPath = false;
      let pollInFlight = false;
      const lastGameSigs = new Map<string, string>();
      let lastDetailSig = "";
      let lastDetailHash = initialCursor.detailHash;
      let lastSbHash = initialCursor.sbHash;
      let lastTargetSbSig = "";
      let lastDetailFetchedAt = 0;
      let detailFetchesInStream = 0;

      const sendRaw = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          doCleanup();
        }
      };

      const send = (event: LiveStreamEvent) => {
        const cursor = onCloudflare
          ? formatEventCursor(lastSeenWirePublishedAt, lastDetailHash, lastSbHash)
          : "";
        const idLine = cursor ? `id: ${cursor}\n` : "";
        sendRaw(`${idLine}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };

      const unsubscribe = hub.subscribe(send);

      const pollWireChanges = async (): Promise<boolean> => {
        if (closed) return false;
        try {
          const liveVer = await readEdgeState<{ updatedAt?: string }>("live:version").catch(
            () => null,
          );
          if (
            liveVer?.updatedAt &&
            lastSeenLiveVersion &&
            liveVer.updatedAt === lastSeenLiveVersion
          ) {
            return false;
          }
          const wire = await getRepo().getWireItems({ limit: 5 });
          const newestWire = wire[0]?.published_at ?? "";
          let emitted = false;
          if (lastSeenWirePublishedAt && newestWire > lastSeenWirePublishedAt) {
            const fresh = wire
              .filter((w) => w.published_at > lastSeenWirePublishedAt)
              .slice(0, 3)
              .reverse();
            for (const item of fresh) {
              if (item.published_at > lastSeenWirePublishedAt) {
                lastSeenWirePublishedAt = item.published_at;
              }
              send({ type: "wire_item", item, source: "live" });
              emitted = true;
            }
          }
          if (newestWire && newestWire > lastSeenWirePublishedAt) {
            lastSeenWirePublishedAt = newestWire;
          }
          if (liveVer?.updatedAt) lastSeenLiveVersion = liveVer.updatedAt;
          return emitted;
        } catch {
          // Best-effort wire polling
          return false;
        }
      };

      const pollCloudflareLiveEdge = async (isInitial: boolean): Promise<void> => {
        if (closed || pollInFlight || getReplayState().active) return;
        pollInFlight = true;
        try {
          const repo = getRepo();
          const sbRes = await fetchLiveEdgeScoreboard(repo, baseGames.length > 0 ? baseGames : undefined);
          if (!sbRes || closed) return;

          baseGames = sbRes.games;
          const scheduleEval = computeScheduleMode(sbRes.games, new Date());

          // Resolve the viewer's focused game (or default first live game)
          const targetGame =
            (requestedGameId
              ? sbRes.games.find((g) => g.game_id === requestedGameId)
              : undefined) ??
            sbRes.liveGames[0] ??
            null;

          const targetSbSig = targetGame ? buildGameSignature(targetGame) : "";
          const targetIsActive =
            targetGame != null &&
            (isActiveLiveGame(targetGame) ||
              (lastDetailHash.length > 0 && targetGame.status === "FINAL"));

          // Cap detail JSON parses to <= 2 per invocation to stay safely under Workers Free 10ms CPU
          const shouldFetchDetail =
            targetIsActive &&
            detailFetchesInStream < 2 &&
            (isInitial ||
              targetSbSig !== lastTargetSbSig ||
              (targetGame.status === "LIVE" && Date.now() - lastDetailFetchedAt >= 13_500));

          let detailRes = null;
          if (shouldFetchDetail && targetGame) {
            detailFetchesInStream += 1;
            detailRes = await fetchLiveEdgeGameDetail(targetGame, repo).catch(() => null);
            if (detailRes) {
              lastTargetSbSig = targetSbSig;
              lastDetailFetchedAt = Date.now();
            }
          }
          if (closed) return;

          const sbCombinedSig = sbRes.games
            .map((g) => `${g.game_id}:${buildGameSignature(g)}`)
            .join("||");
          const currentSbHash = sbCombinedSig ? fnv1aHex(sbCombinedSig) : "";
          const sbChangedSinceResume =
            !hasResumeCursor || !lastSbHash || currentSbHash !== lastSbHash;

          // Emit game updates for changed games (and live/newly-final games on initial connect or when changed across reconnect)
          for (const g of sbRes.games) {
            const effectiveGame =
              detailRes && detailRes.game.game_id === g.game_id ? detailRes.game : g;
            const sig = buildGameSignature(effectiveGame);
            const prevSig = lastGameSigs.get(g.game_id);
            const isActiveTarget = detailRes != null && detailRes.game.game_id === g.game_id;

            if (isActiveTarget && detailRes) {
              const detailHash = fnv1aHex(detailRes.signature);
              const detailChanged =
                detailRes.signature !== lastDetailSig &&
                (!isInitial || !hasResumeCursor || detailHash !== lastDetailHash);
              lastDetailSig = detailRes.signature;
              lastDetailHash = detailHash;
              lastGameSigs.set(g.game_id, sig);
              if (detailChanged) {
                if (currentSbHash) lastSbHash = currentSbHash;
                send({
                  type: "game_update",
                  game: detailRes.game,
                  plays: detailRes.plays.slice(-30),
                  source: "live",
                });
                if (detailRes.boxScores.length > 0) {
                  send({
                    type: "boxscore_update",
                    gameId: detailRes.game.game_id,
                    rows: detailRes.boxScores,
                    source: "live",
                  });
                }
              }
              continue;
            }

            const shouldEmitOnInitial =
              isInitial &&
              sbChangedSinceResume &&
              (isActiveLiveGame(effectiveGame) ||
                (hasResumeCursor && effectiveGame.status === "FINAL"));

            if (shouldEmitOnInitial || (prevSig !== undefined && prevSig !== sig)) {
              if (currentSbHash) lastSbHash = currentSbHash;
              send({ type: "game_update", game: effectiveGame, source: "live" });
            }
            lastGameSigs.set(g.game_id, sig);
          }

          if (currentSbHash) {
            lastSbHash = currentSbHash;
          }

          // Check for new Insider Wire items on every tick (cheap 1-row live:version guard)
          await pollWireChanges();

          const hb: HeartbeatEvent = {
            type: "heartbeat",
            timestamp: new Date().toISOString(),
            latencyMs: detailRes?.latencyMs ?? sbRes.latencyMs,
            schedulerMode: scheduleEval.mode,
            activeProvider: detailRes?.provider ?? sbRes.provider,
            replayActive: getReplayState().active,
          };
          cachedHeartbeat = hb;
          send(hb);
        } catch {
          // Best-effort live edge poll; fallback to existing heartbeat
        } finally {
          pollInFlight = false;
        }
      };

      const pollCloudflareChanges = async (): Promise<boolean> => {
        if (closed) return false;
        try {
          const liveVer = await readEdgeState<{ updatedAt?: string }>("live:version").catch(
            () => null,
          );
          if (
            liveVer?.updatedAt &&
            lastSeenLiveVersion &&
            liveVer.updatedAt === lastSeenLiveVersion
          ) {
            return false;
          }

          const repo = getRepo();
          const [games, wire] = await Promise.all([
            repo.getGames(15),
            repo.getWireItems({ limit: 5 }),
          ]);

          const newestGame = games.reduce((max, g) => (g.updated_at > max ? g.updated_at : max), "");
          if (lastSeenGameUpdatedAt && newestGame > lastSeenGameUpdatedAt) {
            const changed = games.filter((g) => g.updated_at > lastSeenGameUpdatedAt);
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
          if (liveVer?.updatedAt) {
            lastSeenLiveVersion = liveVer.updatedAt;
          }
          return true;
        } catch {
          // Best-effort change polling
          return false;
        }
      };

      const doCleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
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
        void (async () => {
          const repo = getRepo();
          baseGames = await getCachedDbGames(repo);
          if (closed) return;

          const evalNow = computeScheduleMode(baseGames, new Date());
          liveFastPath =
            !wireOnlyScope &&
            (evalNow.mode === "LIVE_WINDOW" || evalNow.mode === "PREGAME_WARMUP");

          sendRaw(liveFastPath ? "retry: 1500\n\n" : "retry: 5000\n\n");

          // Emit initial heartbeat immediately so clients/tests connect without delay
          const initialHb = await buildHeartbeat({
            schedulerMode: evalNow.mode,
            useCachedHealth: true,
          }).catch(() => null);
          if (initialHb && !closed) {
            cachedHeartbeat = initialHb;
            send(initialHb);
          }

          if (closed) return;

          if (liveFastPath) {
            // Immediate live edge snapshot on connect (0 D1 writes; skips unchanged payloads via Last-Event-ID)
            void pollCloudflareLiveEdge(true);
            // Poll every 7s (t=0, 7s, 14s); close cleanly at ~21s with <=2 detail parses (~5-7ms CPU)
            timer = setInterval(() => {
              if (Date.now() - startedAt >= 20_500) {
                doCleanup();
                return;
              }
              void pollCloudflareLiveEdge(false);
            }, 7_000);
          } else {
            void (wireOnlyScope ? pollWireChanges() : pollCloudflareChanges());
            timer = setInterval(() => {
              if (Date.now() - startedAt >= 45_000) {
                doCleanup();
                return;
              }
              const pollPromise = wireOnlyScope ? pollWireChanges() : pollCloudflareChanges();
              void pollPromise.then((changed) => {
                if (changed || !cachedHeartbeat) {
                  return buildHeartbeat({
                    schedulerMode: evalNow.mode,
                    useCachedHealth: true,
                  }).then((hb) => {
                    cachedHeartbeat = hb;
                    send(hb);
                  });
                }
                send({ ...cachedHeartbeat, timestamp: new Date().toISOString() });
              });
            }, 15_000);
          }
        })();
      } else {
        // Local Node.js runtime: realtime hub broadcasts directly from 15s AdaptiveScheduler
        timer = setInterval(() => {
          void buildHeartbeat().then((hb) => {
            cachedHeartbeat = hb;
            send(hb);
          });
        }, 10_000);

        void buildHeartbeat().then((hb) => {
          cachedHeartbeat = hb;
          send(hb);
        });
      }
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
