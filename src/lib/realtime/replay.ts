import crypto from "node:crypto";
import { getRepo } from "@/lib/db";
import { getCachedPlaysForGame } from "@/lib/ingest/boxscore";
import { computeIsClutch, computeTrueShootingPct } from "@/lib/ingest/stats";
import { getRealtimeHub } from "@/lib/realtime/hub";
import type { BoxScoreRow, GameWithTeams, PlayEvent, WireItem } from "@/lib/types";

interface ReplaySession {
  active: boolean;
  gameId: string;
  tickCount: number;
  timer: ReturnType<typeof setInterval> | null;
  game: GameWithTeams;
  boxScores: BoxScoreRow[];
  plays: PlayEvent[];
  clockSeconds: number;
}

const globalForReplay = globalThis as unknown as {
  __courtWireReplay?: ReplaySession | null;
};

function formatClockFromSeconds(sec: number): string {
  const clamped = Math.max(0, sec);
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function getReplayState(): {
  active: boolean;
  gameId: string | null;
  tickCount: number;
} {
  const session = globalForReplay.__courtWireReplay;
  return {
    active: Boolean(session?.active),
    gameId: session?.gameId ?? null,
    tickCount: session?.tickCount ?? 0,
  };
}

async function initReplaySession(requestedGameId?: string): Promise<ReplaySession> {
  const repo = getRepo();
  const games = await repo.getGames(20);
  let target: GameWithTeams | null = null;

  if (requestedGameId) {
    const candidate = await repo.getGameById(requestedGameId);
    if (candidate && (await repo.getBoxScoresForGame(candidate.game_id)).length > 0) {
      target = candidate;
    }
  }
  if (!target) {
    for (const g of games) {
      const box = await repo.getBoxScoresForGame(g.game_id);
      if (box.length > 0) {
        target = g;
        break;
      }
    }
  }
  if (!target) {
    throw new Error("No game with box score rows available for replay");
  }

  const realBox = await repo.getBoxScoresForGame(target.game_id);
  const clonedBox: BoxScoreRow[] = realBox.map((r) => ({ ...r }));

  // Start replay in tight Q4 Clutch territory: 03:42 left, 2-point game
  const awayBase = Math.max(92, target.away_score - 9);
  const homeBase = Math.max(94, awayBase + 2);
  const linescoreAway = target.linescore.away.length >= 3
    ? [...target.linescore.away.slice(0, 3), Math.max(18, awayBase - target.linescore.away.slice(0, 3).reduce((a, b) => a + b, 0))]
    : [26, 25, 24, 19];
  const linescoreHome = target.linescore.home.length >= 3
    ? [...target.linescore.home.slice(0, 3), Math.max(18, homeBase - target.linescore.home.slice(0, 3).reduce((a, b) => a + b, 0))]
    : [24, 27, 25, 20];

  const baseSpark =
    target.lead_sparkline.length > 4
      ? target.lead_sparkline.slice(0, Math.min(36, target.lead_sparkline.length))
      : [
          { period: 1, clock: "12:00", diff: 0, homeScore: 0, awayScore: 0 },
          { period: 2, clock: "06:00", diff: 4, homeScore: 44, awayScore: 40 },
          { period: 3, clock: "04:00", diff: -3, homeScore: 68, awayScore: 71 },
        ];

  const clonedGame: GameWithTeams = {
    ...target,
    status: "LIVE",
    period: 4,
    game_clock: "03:42",
    shot_clock: 14,
    is_clutch: true,
    away_score: awayBase,
    home_score: homeBase,
    linescore: { away: linescoreAway, home: linescoreHome },
    lead_sparkline: [
      ...baseSpark,
      {
        period: 4,
        clock: "03:42",
        diff: homeBase - awayBase,
        homeScore: homeBase,
        awayScore: awayBase,
      },
    ],
    latest_play: `${target.home_team_id} ball — Q4 clutch time replay initialized`,
    updated_at: new Date().toISOString(),
  };

  const session: ReplaySession = {
    active: true,
    gameId: target.game_id,
    tickCount: 0,
    timer: null,
    game: clonedGame,
    boxScores: clonedBox,
    plays: [...getCachedPlaysForGame(target.game_id).slice(-12)],
    clockSeconds: 222, // 03:42
  };
  globalForReplay.__courtWireReplay = session;
  return session;
}

export async function stepReplay(requestedGameId?: string): Promise<{
  game: GameWithTeams;
  boxScores: BoxScoreRow[];
  plays: PlayEvent[];
  tickCount: number;
}> {
  let session = globalForReplay.__courtWireReplay;
  if (!session || !session.active || (requestedGameId && session.gameId !== requestedGameId)) {
    session = await initReplaySession(requestedGameId);
  }

  session.tickCount += 1;
  session.clockSeconds = Math.max(4, session.clockSeconds - 14);
  const newClock = formatClockFromSeconds(session.clockSeconds);

  const scoringAway = session.tickCount % 2 === 1;
  const scoringTeamId = scoringAway ? session.game.away_team_id : session.game.home_team_id;
  const ptsGain = session.tickCount % 3 === 0 ? 3 : 2;

  if (scoringAway) {
    session.game.away_score += ptsGain;
    session.game.linescore.away[3] = (session.game.linescore.away[3] ?? 0) + ptsGain;
  } else {
    session.game.home_score += ptsGain;
    session.game.linescore.home[3] = (session.game.linescore.home[3] ?? 0) + ptsGain;
  }

  // Pick a real active player from the scoring team and update their stats cleanly
  const teamActivePlayers = session.boxScores.filter(
    (r) => r.team_id === scoringTeamId && r.dnp_reason === null,
  );
  const actor =
    teamActivePlayers[(session.tickCount - 1) % Math.max(1, teamActivePlayers.length)];

  if (actor) {
    actor.pts += ptsGain;
    actor.fgm += 1;
    actor.fga += 1;
    if (ptsGain === 3) {
      actor.fg3m += 1;
      actor.fg3a += 1;
    }
    actor.on_court = true;
    actor.ts_pct = computeTrueShootingPct(actor.pts, actor.fga, actor.fta);
    actor.updated_at = new Date().toISOString();
  }

  // Also credit an assist or rebound on another active player
  if (teamActivePlayers.length > 1) {
    const helper = teamActivePlayers[session.tickCount % teamActivePlayers.length];
    if (helper && helper.player_id !== actor?.player_id) {
      if (session.tickCount % 2 === 0) helper.ast += 1;
      else helper.reb += 1;
      helper.updated_at = new Date().toISOString();
    }
  }

  const diff = session.game.home_score - session.game.away_score;
  const prevDiff =
    session.game.lead_sparkline[session.game.lead_sparkline.length - 1]?.diff ?? 0;
  if ((prevDiff > 0 && diff < 0) || (prevDiff < 0 && diff > 0)) {
    session.game.lead_changes += 1;
  }
  session.game.max_lead = Math.max(session.game.max_lead, Math.abs(diff));
  session.game.game_clock = newClock;
  session.game.shot_clock = 18 - (session.tickCount % 12);
  session.game.is_clutch = computeIsClutch(
    "LIVE",
    4,
    newClock,
    session.game.away_score,
    session.game.home_score,
  );
  session.game.updated_at = new Date().toISOString();

  const playText = `${actor?.player_name ?? scoringTeamId} makes ${ptsGain === 3 ? "26-foot three point jumper" : "driving layup"} (${session.game.away_score}-${session.game.home_score})`;
  session.game.latest_play = playText;

  const newPlay: PlayEvent = {
    id: `replay-${session.tickCount}`,
    period: 4,
    clock: newClock,
    text: playText,
    awayScore: session.game.away_score,
    homeScore: session.game.home_score,
    scoringPlay: true,
    teamId: scoringTeamId,
  };
  session.plays = [...session.plays.slice(-24), newPlay];
  session.game.lead_sparkline = [
    ...session.game.lead_sparkline,
    {
      period: 4,
      clock: newClock,
      diff,
      homeScore: session.game.home_score,
      awayScore: session.game.away_score,
    },
  ];

  const hub = getRealtimeHub();
  hub.broadcast({
    type: "game_update",
    game: { ...session.game, linescore: { away: [...session.game.linescore.away], home: [...session.game.linescore.home] } },
    plays: [...session.plays],
    source: "replay",
  });
  hub.broadcast({
    type: "boxscore_update",
    gameId: session.gameId,
    rows: session.boxScores.map((r) => ({ ...r })),
    source: "replay",
  });

  if (session.tickCount % 3 === 0) {
    const wireItem: WireItem = {
      id: `replay-wire-${session.tickCount}`,
      semantic_hash: crypto
        .createHash("sha256")
        .update(`REPLAY:${session.gameId}:${session.tickCount}`)
        .digest("hex"),
      category: "SIDELINE",
      priority_badge: "CLUTCH LIVE",
      headline_vi: `[${session.game.away_team_id}@${session.game.home_team_id}] Clutch Q4 ${newClock} — ${actor?.player_name ?? scoringTeamId} bùng nổ`,
      summary_vi: `Diễn biến trực tiếp Q4 cho thấy thế trận giằng co với ${session.game.lead_changes} lần đổi ngôi dẫn điểm và hàng thủ chuyển sang Drop Coverage.`,
      related_teams: [session.game.away_team_id, session.game.home_team_id],
      related_players: actor ? [actor.player_id] : [],
      primary_source: "COURT//WIRE Replay Engine",
      source_url: null,
      corroborating_sources: ["COURT//WIRE Replay Engine", "Play-by-Play Telemetry"],
      corroborating_count: 2,
      published_at: new Date().toISOString(),
    };
    hub.broadcast({
      type: "wire_item",
      item: wireItem,
      source: "replay",
    });
  }

  return {
    game: session.game,
    boxScores: session.boxScores,
    plays: session.plays,
    tickCount: session.tickCount,
  };
}

export async function startReplay(requestedGameId?: string): Promise<{
  active: boolean;
  gameId: string;
  tickCount: number;
}> {
  await stopReplay(false);
  const session = await initReplaySession(requestedGameId);
  await stepReplay(session.gameId);

  session.timer = setInterval(() => {
    const current = globalForReplay.__courtWireReplay;
    if (!current || !current.active || current.tickCount >= 24) {
      void stopReplay(true);
      return;
    }
    void stepReplay(current.gameId);
  }, 1200);
  if (typeof session.timer.unref === "function") {
    session.timer.unref();
  }

  return {
    active: true,
    gameId: session.gameId,
    tickCount: session.tickCount,
  };
}

export async function stopReplay(broadcastRestore = true): Promise<{ active: boolean }> {
  const session = globalForReplay.__courtWireReplay;
  if (session?.timer) {
    clearInterval(session.timer);
  }
  const prevGameId = session?.gameId;
  globalForReplay.__courtWireReplay = null;

  if (broadcastRestore && prevGameId) {
    const repo = getRepo();
    const realGame = await repo.getGameById(prevGameId);
    const realBox = await repo.getBoxScoresForGame(prevGameId);
    const hub = getRealtimeHub();
    if (realGame) {
      hub.broadcast({
        type: "game_update",
        game: realGame,
        plays: getCachedPlaysForGame(prevGameId).slice(-25),
        source: "live",
      });
    }
    hub.broadcast({
      type: "boxscore_update",
      gameId: prevGameId,
      rows: realBox,
      source: "live",
    });
  }

  return { active: false };
}
