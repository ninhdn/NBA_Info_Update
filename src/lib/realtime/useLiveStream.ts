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

export function useLiveStream(enabled: boolean, callbacks: LiveStreamCallbacks) {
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

    const es = new EventSource("/api/stream/live");

    es.onopen = () => {
      setConnected(true);
    };

    es.onerror = () => {
      setConnected(false);
    };

    const handleHeartbeat = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Extract<LiveStreamEvent, { type: "heartbeat" }>;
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
      es.removeEventListener("heartbeat", handleHeartbeat);
      es.removeEventListener("game_update", handleGameUpdate);
      es.removeEventListener("boxscore_update", handleBoxScoreUpdate);
      es.removeEventListener("wire_item", handleWireItem);
      es.close();
      setConnected(false);
    };
  }, [enabled]);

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
