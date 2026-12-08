"use client";

import { useEffect, useRef, useState } from "react";
import type {
  BoxScoreRow,
  GameWithTeams,
  LiveStreamEvent,
  PlayEvent,
  ProviderMode,
  ScheduleMode,
  WireItem,
} from "@/lib/types";

export interface LiveStreamCallbacks {
  onGameUpdate?: (game: GameWithTeams, plays: PlayEvent[] | undefined, source: "live" | "replay") => void;
  onBoxScoreUpdate?: (gameId: string, rows: BoxScoreRow[], source: "live" | "replay") => void;
  onWireItem?: (item: WireItem, source: "live" | "replay") => void;
}

export function useLiveStream(
  enabled: boolean,
  callbacks: LiveStreamCallbacks,
  options?: { gameId?: string | null; scope?: "matchup" | "wire" | "fantasy" },
) {
  const gameId = options?.gameId ?? null;
  const scope = options?.scope ?? "matchup";
  const [connected, setConnected] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number>(42);
  const [schedulerMode, setSchedulerMode] = useState<ScheduleMode>("IDLE_WINDOW");
  const [activeProvider, setActiveProvider] = useState<ProviderMode>("PRIMARY");
  const [replayActive, setReplayActive] = useState(false);
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);

  const cbRef = useRef(callbacks);
  useEffect(() => {
    cbRef.current = callbacks;
  }, [callbacks]);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const params = new URLSearchParams();
    if (gameId) params.set("gameId", gameId);
    if (scope && scope !== "matchup") params.set("scope", scope);
    const qs = params.toString();
    const streamUrl = qs ? `/api/stream/live?${qs}` : "/api/stream/live";
    const es = new EventSource(streamUrl);
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const clearDisconnectTimer = () => {
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
    };

    es.onopen = () => {
      clearDisconnectTimer();
      setConnected(true);
    };

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        clearDisconnectTimer();
        setConnected(false);
        return;
      }
      // Graceful reconnect tolerance across intentional Cloudflare Worker SSE stream cycles
      if (!disconnectTimer) {
        disconnectTimer = setTimeout(() => {
          disconnectTimer = null;
          setConnected(false);
        }, 4_000);
      }
    };

    const handleHeartbeat = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Extract<LiveStreamEvent, { type: "heartbeat" }>;
        clearDisconnectTimer();
        setConnected(true);
        setLatencyMs(data.latencyMs);
        setSchedulerMode(data.schedulerMode);
        setActiveProvider(data.activeProvider);
        setReplayActive(data.replayActive);
        setLastEventAt(data.timestamp);
      } catch {
        // Ignore parse error
      }
    };

    const handleGameUpdate = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Extract<LiveStreamEvent, { type: "game_update" }>;
        setLastEventAt(new Date().toISOString());
        if (data.source === "replay") setReplayActive(true);
        cbRef.current.onGameUpdate?.(data.game, data.plays, data.source);
      } catch {
        // Ignore parse error
      }
    };

    const handleBoxScoreUpdate = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Extract<LiveStreamEvent, { type: "boxscore_update" }>;
        setLastEventAt(new Date().toISOString());
        cbRef.current.onBoxScoreUpdate?.(data.gameId, data.rows, data.source);
      } catch {
        // Ignore parse error
      }
    };

    const handleWireItem = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Extract<LiveStreamEvent, { type: "wire_item" }>;
        setLastEventAt(new Date().toISOString());
        cbRef.current.onWireItem?.(data.item, data.source);
      } catch {
        // Ignore parse error
      }
    };

    es.addEventListener("heartbeat", handleHeartbeat);
    es.addEventListener("game_update", handleGameUpdate);
    es.addEventListener("boxscore_update", handleBoxScoreUpdate);
    es.addEventListener("wire_item", handleWireItem);

    return () => {
      clearDisconnectTimer();
      es.removeEventListener("heartbeat", handleHeartbeat);
      es.removeEventListener("game_update", handleGameUpdate);
      es.removeEventListener("boxscore_update", handleBoxScoreUpdate);
      es.removeEventListener("wire_item", handleWireItem);
      es.close();
      setConnected(false);
    };
  }, [enabled, gameId, scope]);

  return {
    connected: enabled ? connected : false,
    latencyMs,
    schedulerMode,
    activeProvider,
    replayActive,
    setReplayActive,
    lastEventAt,
  };
}
