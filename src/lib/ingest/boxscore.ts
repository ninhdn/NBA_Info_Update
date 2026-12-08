import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { readEdgeState, writeEdgeState } from "@/lib/cloudflare/state";
import { normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository, UpsertBoxScoreInput } from "@/lib/db/repository";
import { normalizePlayerKeyName } from "@/lib/fantasy/scoring";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { CURRENT_NBA_SEASON } from "@/lib/ingest/fantasy";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import {
  buildContractSummaryFromEspn,
  deriveSeasonAveragesFromFantasyRow,
  evaluateTransferWindow,
  type RawEspnContract,
  syncSingleTeamContractsFromEspn,
} from "@/lib/ingest/player-telemetry";
import {
  computeIsClutch,
  computeTrueShootingPct,
  formatMinutes,
  normalizeNbaClock,
  parseFloatSafe,
  parseIntSafe,
  parseMadeAttempted,
} from "@/lib/ingest/stats";
import type {
  BoxScoreRow,
  ContractSummary,
  Game,
  GameStatus,
  LeadSparklinePoint,
  PlayEvent,
  Player,
  SeasonAverages,
} from "@/lib/types";

export interface NbaCdnBoxScoreResponse {
  game?: {
    gameId: string;
    gameStatus?: number;
    gameStatusText?: string;
    period?: number;
    gameClock?: string;
    awayTeam?: NbaCdnTeamBox;
    homeTeam?: NbaCdnTeamBox;
  };
}

interface NbaCdnTeamBox {
  teamTricode?: string;
  score?: number;
  periods?: Array<{ score?: number }>;
  players?: Array<{
    personId: number;
    name?: string;
    jerseyNum?: string;
    position?: string;
    starter?: string;
    oncourt?: string;
    notPlayingReason?: string;
    statistics?: Record<string, unknown>;
  }>;
}

export interface NbaCdnPbpResponse {
  game?: {
    actions?: Array<{
      actionNumber?: number;
      period?: number;
      clock?: string;
      description?: string;
      scoreHome?: string | number;
      scoreAway?: string | number;
      teamTricode?: string;
    }>;
  };
}

export interface EspnSummaryResponse {
  header?: {
    id?: string;
    competitions?: Array<{
      date?: string;
      status?: {
        displayClock?: string;
        period?: number;
        type?: { name?: string; state?: string; shortDetail?: string };
      };
      competitors?: Array<{
        homeAway?: "home" | "away";
        score?: string;
        linescores?: Array<{ displayValue?: string; value?: number }>;
        team?: { abbreviation?: string; displayName?: string };
      }>;
    }>;
  };
  boxscore?: {
    players?: Array<{
      team?: { abbreviation?: string; displayName?: string };
      statistics?: Array<{
        keys?: string[];
        labels?: string[];
        athletes?: Array<{
          athlete?: {
            id?: string;
            displayName?: string;
            jersey?: string;
            position?: { abbreviation?: string };
          };
          starter?: boolean;
          didNotPlay?: boolean;
          reason?: string;
          active?: boolean;
          stats?: string[];
        }>;
      }>;
    }>;
  };
  plays?: Array<{
    id?: string;
    text?: string;
    awayScore?: number;
    homeScore?: number;
    scoringPlay?: boolean;
    period?: { number?: number };
    clock?: { displayValue?: string };
    team?: { id?: string; abbreviation?: string };
  }>;
}

// In-memory recent plays cache per gameId (populated on boxscore/PBP ingest)
const globalForPlays = globalThis as unknown as {
  __courtWirePlays?: Map<string, PlayEvent[]>;
};
function getPlaysCache(): Map<string, PlayEvent[]> {
  if (!globalForPlays.__courtWirePlays) {
    globalForPlays.__courtWirePlays = new Map();
  }
  return globalForPlays.__courtWirePlays;
}

export function getCachedPlaysForGame(gameId: string): PlayEvent[] {
  return getPlaysCache().get(gameId) ?? [];
}

export async function getCachedPlaysForGameAsync(gameId: string): Promise<PlayEvent[]> {
  const mem = getPlaysCache().get(gameId);
  if (mem && mem.length > 0) return mem;
  if (isCloudflareRuntime()) {
    const cached = await readEdgeState<PlayEvent[]>(`plays:${gameId}`);
    if (cached && cached.length > 0) {
      getPlaysCache().set(gameId, cached);
      return cached;
    }
  }
  return [];
}

export function summarizeTimeline(plays: PlayEvent[], finalAway: number, finalHome: number): {
  sparkline: LeadSparklinePoint[];
  leadChanges: number;
  maxLead: number;
  latestPlay: string | null;
} {
  if (plays.length === 0) {
    return {
      sparkline: [],
      leadChanges: 0,
      maxLead: Math.abs(finalHome - finalAway),
      latestPlay: null,
    };
  }

  let leadChanges = 0;
  let prevSign = 0;
  let maxLead = 0;
  const allPoints: LeadSparklinePoint[] = [{ period: 1, clock: "12:00", diff: 0, homeScore: 0, awayScore: 0 }];

  for (const p of plays) {
    const diff = p.homeScore - p.awayScore;
    if (Math.abs(diff) > maxLead) maxLead = Math.abs(diff);
    const sign = diff > 0 ? 1 : diff < 0 ? -1 : 0;
    if (sign !== 0) {
      if (prevSign !== 0 && sign !== prevSign) {
        leadChanges += 1;
      }
      prevSign = sign;
    }
    allPoints.push({
      period: p.period,
      clock: p.clock,
      diff,
      homeScore: p.homeScore,
      awayScore: p.awayScore,
    });
  }

  // Downsample cleanly to <= 64 points while preserving first and last points
  const targetCount = 60;
  let sparkline: LeadSparklinePoint[];
  if (allPoints.length <= targetCount) {
    sparkline = allPoints;
  } else {
    sparkline = [];
    const step = (allPoints.length - 1) / (targetCount - 1);
    for (let i = 0; i < targetCount - 1; i++) {
      sparkline.push(allPoints[Math.round(i * step)]);
    }
    sparkline.push(allPoints[allPoints.length - 1]);
  }

  const lastWithText = [...plays].reverse().find((p) => p.text && p.text.trim().length > 0);
  return {
    sparkline,
    leadChanges,
    maxLead,
    latestPlay: lastWithText?.text ?? null,
  };
}

export interface ParsedBoxPayload {
  status?: GameStatus;
  period?: number;
  gameClock?: string;
  awayScore?: number;
  homeScore?: number;
  linescore?: { away: number[]; home: number[] };
  plays: PlayEvent[];
  athletes: Array<{
    nbaPlayerId?: number | null;
    espnPlayerId?: number | null;
    teamId: string;
    fullName: string;
    jersey: string | null;
    position: string | null;
    isStarter: boolean;
    onCourt: boolean;
    dnpReason: string | null;
    minutes: string;
    pts: number;
    reb: number;
    ast: number;
    stl: number;
    blk: number;
    tov: number;
    pf: number;
    fgm: number;
    fga: number;
    fg3m: number;
    fg3a: number;
    ftm: number;
    fta: number;
    plusMinus: number;
    tsPct: number;
  }>;
}

export function parseNbaBoxScorePayload(
  boxRes: NbaCdnBoxScoreResponse,
  pbpRes: NbaCdnPbpResponse,
  game: Pick<Game, "status" | "period" | "away_score" | "home_score">,
): ParsedBoxPayload {
  const g = boxRes.game;
  if (!g) throw new Error("Missing game object in NBA CDN boxscore");

  const athletes: ParsedBoxPayload["athletes"] = [];
  for (const teamSide of [g.awayTeam, g.homeTeam]) {
    const teamId = normalizeTeamCode(teamSide?.teamTricode);
    if (!teamId || !teamSide?.players) continue;
    for (const p of teamSide.players) {
      const s = p.statistics ?? {};
      const dnp = p.notPlayingReason ? String(p.notPlayingReason) : null;
      const pts = parseIntSafe(s.points, 0);
      const fga = parseIntSafe(s.fieldGoalsAttempted, 0);
      const fta = parseIntSafe(s.freeThrowsAttempted, 0);
      athletes.push({
        nbaPlayerId: p.personId,
        teamId,
        fullName: p.name || "Unknown Player",
        jersey: p.jerseyNum ?? null,
        position: p.position ?? null,
        isStarter: p.starter === "1",
        onCourt: p.oncourt === "1",
        dnpReason: dnp,
        minutes: dnp ? "00:00" : formatMinutes(s.minutesCalculated ?? s.minutes),
        pts,
        reb: parseIntSafe(s.reboundsTotal, 0),
        ast: parseIntSafe(s.assists, 0),
        stl: parseIntSafe(s.steals, 0),
        blk: parseIntSafe(s.blocks, 0),
        tov: parseIntSafe(s.turnovers, 0),
        pf: parseIntSafe(s.foulsPersonal, 0),
        fgm: parseIntSafe(s.fieldGoalsMade, 0),
        fga,
        fg3m: parseIntSafe(s.threePointersMade, 0),
        fg3a: parseIntSafe(s.threePointersAttempted, 0),
        ftm: parseIntSafe(s.freeThrowsMade, 0),
        fta,
        plusMinus: parseIntSafe(s.plusMinusPoints, 0),
        tsPct: dnp ? 0 : computeTrueShootingPct(pts, fga, fta),
      });
    }
  }

  const plays: PlayEvent[] = (pbpRes.game?.actions ?? []).map((a) => ({
    id: String(a.actionNumber ?? ""),
    period: parseIntSafe(a.period, 1),
    clock: normalizeNbaClock(a.clock),
    text: a.description ?? "",
    awayScore: parseIntSafe(a.scoreAway, 0),
    homeScore: parseIntSafe(a.scoreHome, 0),
    teamId: normalizeTeamCode(a.teamTricode),
  }));

  const statusText = (g.gameStatusText ?? "").toUpperCase();
  const status: GameStatus =
    g.gameStatus === 3
      ? "FINAL"
      : g.gameStatus === 2
        ? statusText.includes("HALF")
          ? "HALFTIME"
          : "LIVE"
        : game.status;

  return {
    status,
    period: parseIntSafe(g.period, game.period),
    gameClock: status === "FINAL" ? "0:00" : normalizeNbaClock(g.gameClock),
    awayScore: parseIntSafe(g.awayTeam?.score, game.away_score),
    homeScore: parseIntSafe(g.homeTeam?.score, game.home_score),
    linescore: {
      away: (g.awayTeam?.periods ?? []).map((pr) => parseIntSafe(pr.score, 0)),
      home: (g.homeTeam?.periods ?? []).map((pr) => parseIntSafe(pr.score, 0)),
    },
    plays,
    athletes,
  };
}

export function parseEspnSummaryPayload(
  summ: EspnSummaryResponse,
  game: Pick<Game, "status" | "period" | "game_clock" | "away_score" | "home_score" | "linescore">,
): ParsedBoxPayload {
  const comp = summ.header?.competitions?.[0];
  const awayComp = comp?.competitors?.find((c) => c.homeAway === "away");
  const homeComp = comp?.competitors?.find((c) => c.homeAway === "home");
  const typeName = (comp?.status?.type?.name ?? "").toUpperCase();
  const shortDetail = (comp?.status?.type?.shortDetail ?? "").toUpperCase();
  const state = comp?.status?.type?.state;
  const status: GameStatus =
    typeName.includes("HALFTIME") || shortDetail.includes("HALFTIME")
      ? "HALFTIME"
      : state === "in"
        ? "LIVE"
        : state === "post"
          ? "FINAL"
          : game.status;

  const athletes: ParsedBoxPayload["athletes"] = [];
  for (const teamGroup of summ.boxscore?.players ?? []) {
    const teamId =
      normalizeTeamCode(teamGroup.team?.abbreviation) ??
      normalizeTeamCode(teamGroup.team?.displayName);
    if (!teamId) continue;

    const statBlock = teamGroup.statistics?.[0];
    if (!statBlock) continue;
    const labels = (statBlock.labels ?? []).map((l) => l.toUpperCase());

    for (const entry of statBlock.athletes ?? []) {
      const displayName = entry.athlete?.displayName?.trim();
      if (!displayName) continue;
      const espnPlayerId = entry.athlete?.id ? parseIntSafe(entry.athlete.id, 0) || null : null;
      const statsArr = entry.stats ?? [];

      // CRITICAL: ESPN puts reason="COACH'S DECISION" on active players too!
      // Only mark DNP when entry.didNotPlay === true OR statsArr is empty.
      const isDnp = Boolean(entry.didNotPlay) || statsArr.length === 0;
      const dnpReason = isDnp ? (entry.reason || "DNP") : null;

      const statMap = new Map<string, string>();
      labels.forEach((lbl, idx) => {
        if (statsArr[idx] !== undefined) {
          statMap.set(lbl, statsArr[idx]);
        }
      });

      const fg = parseMadeAttempted(statMap.get("FG"));
      const tp = parseMadeAttempted(statMap.get("3PT"));
      const ft = parseMadeAttempted(statMap.get("FT"));
      const pts = isDnp ? 0 : parseIntSafe(statMap.get("PTS"), 0);

      athletes.push({
        espnPlayerId,
        teamId,
        fullName: displayName,
        jersey: entry.athlete?.jersey ?? null,
        position: entry.athlete?.position?.abbreviation ?? null,
        isStarter: Boolean(entry.starter),
        onCourt: !isDnp && status === "LIVE" && Boolean(entry.active ?? entry.starter),
        dnpReason,
        minutes: isDnp ? "00:00" : formatMinutes(statMap.get("MIN")),
        pts,
        reb: isDnp ? 0 : parseIntSafe(statMap.get("REB"), 0),
        ast: isDnp ? 0 : parseIntSafe(statMap.get("AST"), 0),
        stl: isDnp ? 0 : parseIntSafe(statMap.get("STL"), 0),
        blk: isDnp ? 0 : parseIntSafe(statMap.get("BLK"), 0),
        tov: isDnp ? 0 : parseIntSafe(statMap.get("TO"), 0),
        pf: isDnp ? 0 : parseIntSafe(statMap.get("PF"), 0),
        fgm: fg.made,
        fga: fg.attempted,
        fg3m: tp.made,
        fg3a: tp.attempted,
        ftm: ft.made,
        fta: ft.attempted,
        plusMinus: isDnp ? 0 : parseIntSafe(statMap.get("+/-"), 0),
        tsPct: isDnp ? 0 : computeTrueShootingPct(pts, fg.attempted, ft.attempted),
      });
    }
  }

  const plays: PlayEvent[] = (summ.plays ?? []).map((p) => ({
    id: p.id,
    period: parseIntSafe(p.period?.number, 1),
    clock: normalizeNbaClock(p.clock?.displayValue ?? "0:00"),
    text: p.text ?? "",
    awayScore: parseIntSafe(p.awayScore, 0),
    homeScore: parseIntSafe(p.homeScore, 0),
    scoringPlay: Boolean(p.scoringPlay),
    teamId: normalizeTeamCode(p.team?.abbreviation) ?? null,
  }));

  return {
    status,
    period: parseIntSafe(comp?.status?.period, game.period),
    gameClock:
      status === "FINAL"
        ? "0:00"
        : normalizeNbaClock(comp?.status?.displayClock ?? game.game_clock),
    awayScore: parseIntSafe(awayComp?.score, game.away_score),
    homeScore: parseIntSafe(homeComp?.score, game.home_score),
    linescore:
      awayComp?.linescores?.length && homeComp?.linescores?.length
        ? {
            away: awayComp.linescores.map((l) => parseIntSafe(l.displayValue ?? l.value, 0)),
            home: homeComp.linescores.map((l) => parseIntSafe(l.displayValue ?? l.value, 0)),
          }
        : game.linescore,
    plays,
    athletes,
  };
}

export async function ingestGameBoxScore(
  game: Game,
  repo: CourtWireRepository = getRepo(),
  options?: {
    prefetchedPlayers?: Player[];
    skipReturnFetch?: boolean;
  },
): Promise<{
  boxScores: BoxScoreRow[];
  plays: PlayEvent[];
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
}> {
  if (game.status === "SCHEDULED" || game.status === "POSTPONED") {
    return {
      boxScores: options?.skipReturnFetch ? [] : await repo.getBoxScoresForGame(game.game_id),
      plays: getCachedPlaysForGame(game.game_id),
      provider: "PRIMARY",
      latencyMs: 0,
    };
  }

  const nbaIdCandidate = /^\d{10}$/.test(game.game_id) ? game.game_id : null;
  const espnId = game.espn_event_id || game.game_id.replace(/^espn_/, "");

  const result = await executeWithCircuitBreaker<ParsedBoxPayload>({
    workerName: "boxscore",
    repo,
    primary: async () => {
      if (!nbaIdCandidate) {
        throw new Error("No 10-digit NBA CDN gameId available; falling back to ESPN summary");
      }
      const [boxRes, pbpRes] = await Promise.all([
        fetchJsonWithHeaders<NbaCdnBoxScoreResponse>(
          `https://cdn.nba.com/static/json/liveData/boxscore/boxscore_${nbaIdCandidate}.json`,
        ),
        fetchJsonWithHeaders<NbaCdnPbpResponse>(
          `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${nbaIdCandidate}.json`,
        ).catch(() => ({ game: { actions: [] } }) as NbaCdnPbpResponse),
      ]);
      return parseNbaBoxScorePayload(boxRes, pbpRes, game);
    },
    fallback: async () => {
      const summ = await fetchJsonWithHeaders<EspnSummaryResponse>(
        `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${espnId}`,
      );
      return parseEspnSummaryPayload(summ, game);
    },
    validate: (p) => p != null && Array.isArray(p.athletes),
  });

  const payload = result.data;
  const allPlayers = options?.prefetchedPlayers ?? (await repo.getAllPlayers());
  const byNbaId = new Map<number, Player>();
  const byEspnId = new Map<number, Player>();
  const byTeamAndName = new Map<string, Player>();
  const byName = new Map<string, Player>();

  const registerPlayer = (p: Player) => {
    if (p.nba_player_id != null) byNbaId.set(p.nba_player_id, p);
    if (p.espn_player_id != null) byEspnId.set(p.espn_player_id, p);
    const normName = p.full_name.trim().toLowerCase();
    if (p.team_id) byTeamAndName.set(`${p.team_id}:${normName}`, p);
    if (!byName.has(normName)) byName.set(normName, p);
  };
  for (const p of allPlayers) registerPlayer(p);

  const upserts: UpsertBoxScoreInput[] = [];
  for (const a of payload.athletes) {
    const trimmedName = a.fullName.trim();
    const normName = trimmedName.toLowerCase();
    let matched: Player | undefined;
    if (a.nbaPlayerId != null) matched = byNbaId.get(a.nbaPlayerId);
    if (!matched && a.espnPlayerId != null) matched = byEspnId.get(a.espnPlayerId);
    if (!matched && trimmedName) {
      matched = byTeamAndName.get(`${a.teamId}:${normName}`) ?? byName.get(normName);
    }

    let player: Player;
    if (
      !matched ||
      (a.nbaPlayerId ?? matched.nba_player_id) !== matched.nba_player_id ||
      (a.espnPlayerId ?? matched.espn_player_id) !== matched.espn_player_id ||
      (a.teamId ?? matched.team_id) !== matched.team_id ||
      trimmedName !== matched.full_name ||
      (a.jersey ?? matched.jersey_number) !== matched.jersey_number ||
      (a.position ?? matched.position) !== matched.position
    ) {
      player = await repo.upsertPlayer({
        nba_player_id: a.nbaPlayerId ?? null,
        espn_player_id: a.espnPlayerId ?? null,
        team_id: a.teamId,
        full_name: a.fullName,
        jersey_number: a.jersey,
        position: a.position,
      });
      registerPlayer(player);
    } else {
      player = matched;
    }

    upserts.push({
      game_id: game.game_id,
      player_id: player.id,
      team_id: a.teamId,
      is_starter: a.isStarter,
      on_court: a.onCourt,
      dnp_reason: a.dnpReason,
      minutes: a.minutes,
      pts: a.pts,
      reb: a.reb,
      ast: a.ast,
      stl: a.stl,
      blk: a.blk,
      tov: a.tov,
      pf: a.pf,
      fgm: a.fgm,
      fga: a.fga,
      fg3m: a.fg3m,
      fg3a: a.fg3a,
      ftm: a.ftm,
      fta: a.fta,
      plus_minus: a.plusMinus,
      ts_pct: a.tsPct,
    });
  }

  await repo.upsertBoxScores(upserts);

  const awayScore = payload.awayScore ?? game.away_score;
  const homeScore = payload.homeScore ?? game.home_score;
  const status = payload.status ?? game.status;
  const period = payload.period ?? game.period;
  const gameClock = payload.gameClock ?? game.game_clock;
  const timeline = summarizeTimeline(payload.plays, awayScore, homeScore);

  await repo.upsertGame({
    game_id: game.game_id,
    espn_event_id: game.espn_event_id,
    season_stage: game.season_stage,
    game_date: game.game_date,
    start_time_utc: game.start_time_utc,
    arena_name: game.arena_name,
    status,
    period,
    game_clock: gameClock,
    shot_clock: game.shot_clock,
    is_clutch: computeIsClutch(status, period, gameClock, awayScore, homeScore),
    away_team_id: game.away_team_id,
    home_team_id: game.home_team_id,
    away_score: awayScore,
    home_score: homeScore,
    linescore: payload.linescore ?? game.linescore,
    lead_changes: timeline.leadChanges,
    max_lead: timeline.maxLead,
    lead_sparkline: timeline.sparkline,
    latest_play: timeline.latestPlay ?? game.latest_play,
  });

  if (payload.plays.length > 0) {
    const prevPlays = getPlaysCache().get(game.game_id);
    const playsChanged =
      !prevPlays ||
      prevPlays.length !== payload.plays.length ||
      prevPlays[prevPlays.length - 1]?.id !== payload.plays[payload.plays.length - 1]?.id ||
      prevPlays[prevPlays.length - 1]?.text !== payload.plays[payload.plays.length - 1]?.text;
    getPlaysCache().set(game.game_id, payload.plays);
    if (isCloudflareRuntime() && playsChanged) {
      await writeEdgeState(`plays:${game.game_id}`, payload.plays.slice(-60), 6 * 3600).catch(
        () => null,
      );
    }
  }

  return {
    boxScores: options?.skipReturnFetch ? [] : await repo.getBoxScoresForGame(game.game_id),
    plays: payload.plays,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}

export async function enrichPlayerProfile(
  player: Player,
  repo: CourtWireRepository = getRepo(),
): Promise<Player> {
  const hasInitialStats =
    Boolean(player.season_averages && player.season_averages.pts !== undefined);
  const hasInitialContract = Boolean(
    player.contract_summary?.synced_at || player.contract_summary?.salary_current,
  );
  if (hasInitialStats && hasInitialContract) {
    return player;
  }

  let workingPlayer = player;
  let seasonAverages: SeasonAverages = { ...workingPlayer.season_averages };
  let contractSummary: ContractSummary = { ...workingPlayer.contract_summary };
  let espnPlayerId = workingPlayer.espn_player_id;
  let isTwoWay = workingPlayer.is_two_way;
  let changed = false;
  const nowUtc = new Date();
  const nowIso = nowUtc.toISOString();

  // 1. Hydrate contract & ESPN ID via single-team roster fetch ONLY if never synced yet
  let rosterFetchSucceeded = false;
  if (!hasInitialContract && workingPlayer.team_id) {
    try {
      await syncSingleTeamContractsFromEspn(workingPlayer.team_id, repo, nowUtc);
      rosterFetchSucceeded = true;
    } catch {
      rosterFetchSucceeded = false;
    }
    const refreshed = await repo.getPlayerById(workingPlayer.id);
    if (refreshed) {
      workingPlayer = refreshed;
      espnPlayerId = refreshed.espn_player_id ?? espnPlayerId;
      isTwoWay = refreshed.is_two_way;
      contractSummary = { ...refreshed.contract_summary };
      if (refreshed.season_averages?.pts !== undefined) {
        seasonAverages = { ...refreshed.season_averages };
      }
    }
  }

  const hasStatsNow = seasonAverages.pts !== undefined;
  const hasContractNow = Boolean(
    contractSummary.synced_at || contractSummary.salary_current,
  );

  // 2. Hydrate season averages from local post-game DB cache first (0 external HTTP requests)
  if (!hasStatsNow) {
    const seasonRows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON).catch(() => []);
    const normTarget = normalizePlayerKeyName(workingPlayer.full_name);
    const matchedRow =
      (espnPlayerId != null
        ? seasonRows.find((r) => r.espn_player_id === espnPlayerId)
        : undefined) ??
      (workingPlayer.team_id
        ? seasonRows.find(
            (r) =>
              r.team_id === workingPlayer.team_id &&
              normalizePlayerKeyName(r.player_name) === normTarget,
          )
        : undefined) ??
      seasonRows.find((r) => normalizePlayerKeyName(r.player_name) === normTarget);

    if (matchedRow && matchedRow.gp > 0) {
      seasonAverages = deriveSeasonAveragesFromFantasyRow(matchedRow, nowIso, "db_cache");
      changed = true;
      if (espnPlayerId == null && matchedRow.espn_player_id != null) {
        const owner = await repo.getPlayerByEspnId(matchedRow.espn_player_id);
        if (!owner || owner.id === workingPlayer.id) {
          espnPlayerId = matchedRow.espn_player_id;
        }
      }
    } else if (espnPlayerId != null) {
      // Never fetch live-game averages mid-game; only allow one-time init if player's team is not LIVE/HALFTIME
      const recentGames = await repo.getGames(15).catch(() => []);
      const teamCurrentlyLive = workingPlayer.team_id
        ? recentGames.some(
            (g) =>
              (g.status === "LIVE" || g.status === "HALFTIME") &&
              (g.away_team_id === workingPlayer.team_id ||
                g.home_team_id === workingPlayer.team_id),
          )
        : false;

      if (!teamCurrentlyLive) {
        const statsRes = await fetchJsonWithHeaders<{
          categories?: Array<{
            name?: string;
            labels?: string[];
            statistics?: Array<{
              season?: { displayName?: string; year?: number };
              stats?: string[];
            }>;
          }>;
        }>(
          `https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/${espnPlayerId}/stats`,
          { timeoutMs: 4500 },
        ).catch(() => null);

        const avgCat = statsRes?.categories?.find((c) => c.name === "averages");
        const labels = (avgCat?.labels ?? []).map((l) => l.toUpperCase());
        const latestRow = avgCat?.statistics?.[avgCat.statistics.length - 1];
        if (latestRow?.stats?.length) {
          const m = new Map<string, string>();
          labels.forEach((l, i) => {
            if (latestRow.stats?.[i] !== undefined) m.set(l, latestRow.stats[i]);
          });
          const fgMa = parseMadeAttempted(m.get("FG"));
          const ftMa = parseMadeAttempted(m.get("FT"));
          const pts = parseFloatSafe(m.get("PTS"), 0);
          seasonAverages = {
            season: latestRow.season?.displayName ?? CURRENT_NBA_SEASON,
            gp: parseIntSafe(m.get("GP"), 0),
            min: m.get("MIN") ?? "0.0",
            pts,
            reb: parseFloatSafe(m.get("REB"), 0),
            ast: parseFloatSafe(m.get("AST"), 0),
            stl: parseFloatSafe(m.get("STL"), 0),
            blk: parseFloatSafe(m.get("BLK"), 0),
            fg_pct: parseFloatSafe(m.get("FG%"), 0),
            fg3_pct: parseFloatSafe(m.get("3P%"), 0),
            ft_pct: parseFloatSafe(m.get("FT%"), 0),
            ts_pct: computeTrueShootingPct(pts, fgMa.attempted, ftMa.attempted),
            synced_at: nowIso,
            synced_after_game_id: "profile_init",
          };
          changed = true;
        }
      }
    }
  }

  // 3. Fallback single-player contract lookup ONLY if roster sync didn't populate synced_at
  if (!hasContractNow) {
    const win = evaluateTransferWindow(nowUtc);
    let rawContract: RawEspnContract | undefined;
    let coreFetchSucceeded = false;
    if (espnPlayerId != null) {
      const coreRes = await fetchJsonWithHeaders<{
        contract?: RawEspnContract;
      }>(
        `https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/athletes/${espnPlayerId}`,
        { timeoutMs: 4500 },
      ).catch(() => null);
      if (coreRes !== null) {
        coreFetchSucceeded = true;
        rawContract = coreRes.contract;
      }
    }

    // Only stamp contract_summary (including "Undisclosed") if at least one network source responded
    if (rosterFetchSucceeded || coreFetchSucceeded) {
      const built = buildContractSummaryFromEspn(
        rawContract,
        isTwoWay,
        nowIso,
        win.window,
        contractSummary,
      );
      contractSummary = built.contract;
      isTwoWay = built.isTwoWay;
      changed = true;
    }
  }

  if (!changed) {
    return workingPlayer;
  }

  return await repo.upsertPlayer({
    nba_player_id: workingPlayer.nba_player_id,
    espn_player_id: espnPlayerId,
    team_id: workingPlayer.team_id,
    full_name: workingPlayer.full_name,
    jersey_number: workingPlayer.jersey_number,
    position: workingPlayer.position,
    is_two_way: isTwoWay,
    contract_summary: contractSummary,
    season_averages: seasonAverages,
  });
}
