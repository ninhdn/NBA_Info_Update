"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { InsiderWirePanel } from "@/components/InsiderWirePanel";
import { MatchupCenter } from "@/components/MatchupCenter";
import { PlayerDrawer } from "@/components/PlayerDrawer";
import { ScoreboardTicker } from "@/components/ScoreboardTicker";
import { SystemBar } from "@/components/SystemBar";
import { useLiveStream } from "@/lib/realtime/useLiveStream";
import type {
  BoxScoreRow,
  GameWithTeams,
  InjuryReport,
  PlayEvent,
  ProviderMode,
  ScheduleMode,
  WireItem,
} from "@/lib/types";

interface CourtWireShellProps {
  initialGames: GameWithTeams[];
  initialActiveGame: GameWithTeams | null;
  initialBoxScores: BoxScoreRow[];
  initialInjuries: InjuryReport[];
  initialPlays: PlayEvent[];
  initialWireItems: WireItem[];
  initialLatencyMs: number;
  initialSchedulerMode: ScheduleMode;
  initialProvider: ProviderMode;
  initialNowMs: number;
}

export function CourtWireShell({
  initialGames,
  initialActiveGame,
  initialBoxScores,
  initialInjuries,
  initialPlays,
  initialWireItems,
  initialLatencyMs,
  initialSchedulerMode,
  initialProvider,
  initialNowMs,
}: CourtWireShellProps) {
  const [games, setGames] = useState<GameWithTeams[]>(initialGames);
  const [activeGame, setActiveGame] = useState<GameWithTeams | null>(initialActiveGame);
  const [boxScores, setBoxScores] = useState<BoxScoreRow[]>(initialBoxScores);
  const [injuries, setInjuries] = useState<InjuryReport[]>(initialInjuries);
  const [plays, setPlays] = useState<PlayEvent[]>(initialPlays);
  const [wireItems, setWireItems] = useState<WireItem[]>(initialWireItems);

  const [selectedTeamId, setSelectedTeamId] = useState<string>(
    initialActiveGame?.away_team_id ?? "",
  );
  const [drawerPlayerId, setDrawerPlayerId] = useState<string | null>(null);
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [replayBusy, setReplayBusy] = useState(false);

  const [scoreFlashTokens, setScoreFlashTokens] = useState<Record<string, number>>({});
  const [cellFlashTokens, setCellFlashTokens] = useState<Record<string, number>>({});

  const activeGameIdRef = useRef<string>(initialActiveGame?.game_id ?? "");
  useEffect(() => {
    activeGameIdRef.current = activeGame?.game_id ?? "";
  }, [activeGame?.game_id]);

  const prevBoxMapRef = useRef<Map<string, BoxScoreRow>>(
    new Map(initialBoxScores.map((r) => [r.player_id, r])),
  );

  const handleGameUpdate = useCallback(
    (incomingGame: GameWithTeams, incomingPlays?: PlayEvent[]) => {
      setGames((prev) => {
        let awayChanged = false;
        let homeChanged = false;
        const next = prev.map((g) => {
          if (g.game_id !== incomingGame.game_id) return g;
          if (g.away_score !== incomingGame.away_score) awayChanged = true;
          if (g.home_score !== incomingGame.home_score) homeChanged = true;
          return incomingGame;
        });
        if (!prev.some((g) => g.game_id === incomingGame.game_id)) {
          next.unshift(incomingGame);
        }
        if (awayChanged || homeChanged) {
          setScoreFlashTokens((toks) => ({
            ...toks,
            ...(awayChanged
              ? { [`${incomingGame.game_id}:away`]: (toks[`${incomingGame.game_id}:away`] ?? 0) + 1 }
              : {}),
            ...(homeChanged
              ? { [`${incomingGame.game_id}:home`]: (toks[`${incomingGame.game_id}:home`] ?? 0) + 1 }
              : {}),
          }));
        }
        return next;
      });

      if (activeGameIdRef.current === incomingGame.game_id) {
        setActiveGame(incomingGame);
        if (incomingPlays) {
          setPlays([...incomingPlays].reverse());
        }
      }
    },
    [],
  );

  const handleBoxScoreUpdate = useCallback((gameId: string, rows: BoxScoreRow[]) => {
    if (activeGameIdRef.current !== gameId) return;

    const prevMap = prevBoxMapRef.current;
    const changedKeys: string[] = [];

    for (const r of rows) {
      const prev = prevMap.get(r.player_id);
      if (!prev) continue;
      if (prev.minutes !== r.minutes) changedKeys.push(`${r.player_id}:minutes`);
      if (prev.pts !== r.pts) changedKeys.push(`${r.player_id}:pts`);
      if (prev.reb !== r.reb) changedKeys.push(`${r.player_id}:reb`);
      if (prev.ast !== r.ast) changedKeys.push(`${r.player_id}:ast`);
      if (prev.stl !== r.stl) changedKeys.push(`${r.player_id}:stl`);
      if (prev.blk !== r.blk) changedKeys.push(`${r.player_id}:blk`);
      if (prev.tov !== r.tov) changedKeys.push(`${r.player_id}:tov`);
      if (prev.fgm !== r.fgm || prev.fga !== r.fga) changedKeys.push(`${r.player_id}:fg`);
      if (prev.fg3m !== r.fg3m || prev.fg3a !== r.fg3a) changedKeys.push(`${r.player_id}:fg3`);
      if (prev.ftm !== r.ftm || prev.fta !== r.fta) changedKeys.push(`${r.player_id}:ft`);
      if (prev.plus_minus !== r.plus_minus) changedKeys.push(`${r.player_id}:plus_minus`);
      if (prev.ts_pct !== r.ts_pct) changedKeys.push(`${r.player_id}:ts_pct`);
    }

    prevBoxMapRef.current = new Map(rows.map((r) => [r.player_id, r]));
    setBoxScores(rows);

    if (changedKeys.length > 0) {
      setCellFlashTokens((prev) => {
        const next = { ...prev };
        for (const k of changedKeys) {
          next[k] = (next[k] ?? 0) + 1;
        }
        return next;
      });
    }
  }, []);

  const handleWireItem = useCallback((item: WireItem) => {
    setWireItems((prev) => {
      const idx = prev.findIndex((p) => p.id === item.id || p.semantic_hash === item.semantic_hash);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = item;
        return copy;
      }
      return [item, ...prev].slice(0, 80);
    });
  }, []);

  const stream = useLiveStream(liveEnabled, {
    onGameUpdate: handleGameUpdate,
    onBoxScoreUpdate: handleBoxScoreUpdate,
    onWireItem: handleWireItem,
  });

  const handleSelectGame = async (gameId: string) => {
    try {
      const res = await fetch(`/api/games/${encodeURIComponent(gameId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        game: GameWithTeams;
        boxScores: BoxScoreRow[];
        injuries: InjuryReport[];
        plays: PlayEvent[];
      };
      prevBoxMapRef.current = new Map(data.boxScores.map((r) => [r.player_id, r]));
      setCellFlashTokens({});
      setActiveGame(data.game);
      setBoxScores(data.boxScores);
      setInjuries(data.injuries);
      setPlays(data.plays);
      setSelectedTeamId(data.game.away_team_id);
    } catch {
      // Ignore transient fetch error
    }
  };

  const handleToggleReplay = async () => {
    setReplayBusy(true);
    try {
      if (stream.replayActive) {
        await fetch("/api/replay/stop", { method: "POST" });
        stream.setReplayActive(false);
      } else {
        const res = await fetch("/api/replay/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gameId: activeGame?.game_id }),
        });
        if (res.ok) {
          const data = (await res.json()) as { active: boolean; gameId: string };
          stream.setReplayActive(data.active);
          if (data.gameId && data.gameId !== activeGame?.game_id) {
            await handleSelectGame(data.gameId);
          }
        }
      }
    } finally {
      setReplayBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#090A0C]">
      <SystemBar
        connected={stream.connected}
        liveEnabled={liveEnabled}
        onToggleLive={() => setLiveEnabled((v) => !v)}
        latencyMs={stream.lastEventAt ? stream.latencyMs : initialLatencyMs}
        schedulerMode={stream.lastEventAt ? stream.schedulerMode : initialSchedulerMode}
        activeProvider={stream.lastEventAt ? stream.activeProvider : initialProvider}
        replayActive={stream.replayActive}
        onToggleReplay={handleToggleReplay}
        replayBusy={replayBusy}
      />

      <ScoreboardTicker
        games={games}
        selectedGameId={activeGame?.game_id ?? ""}
        onSelectGame={handleSelectGame}
        scoreFlashTokens={scoreFlashTokens}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-3 lg:px-4 py-3">
        <h1 className="sr-only">COURT//WIRE NBA Real-Time Matchup and Insider Terminal</h1>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
          <div className="lg:col-span-8 min-w-0">
            {activeGame ? (
              <MatchupCenter
                game={activeGame}
                boxScores={boxScores}
                injuries={injuries}
                plays={plays}
                selectedTeamId={selectedTeamId || activeGame.away_team_id}
                onSelectTeam={setSelectedTeamId}
                onSelectPlayer={setDrawerPlayerId}
                scoreFlashTokens={scoreFlashTokens}
                cellFlashTokens={cellFlashTokens}
              />
            ) : (
              <div className="bg-[#111317] border border-[#23272F] p-8 text-center text-xs font-mono-num text-[#636B78]">
                NO GAMES SCHEDULED IN ACTIVE WINDOW
              </div>
            )}
          </div>

          <div className="lg:col-span-4 min-w-0 lg:sticky lg:top-13">
            <InsiderWirePanel items={wireItems} initialNowMs={initialNowMs} />
          </div>
        </div>
      </main>

      <PlayerDrawer
        playerId={drawerPlayerId}
        onClose={() => setDrawerPlayerId(null)}
      />
    </div>
  );
}
