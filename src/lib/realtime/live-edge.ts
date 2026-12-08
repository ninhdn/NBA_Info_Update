import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { normalizeTeamCode } from "@/lib/data/nba-teams";
import type { CourtWireRepository, UpsertGameInput } from "@/lib/db/repository";
import {
  type EspnSummaryResponse,
  type NbaCdnBoxScoreResponse,
  type NbaCdnPbpResponse,
  type ParsedBoxPayload,
  parseEspnSummaryPayload,
  parseNbaBoxScorePayload,
  summarizeTimeline,
} from "@/lib/ingest/boxscore";
import { fetchJsonWithEtag, fetchJsonWithHeaders } from "@/lib/ingest/http";
import {
  type EspnScoreboardResponse,
  type NbaCdnScoreboardResponse,
  parseEspnEvents,
  parseNbaScoreboardResponse,
} from "@/lib/ingest/scoreboard";
import { computeIsClutch, normalizeNbaClock, parseIntSafe } from "@/lib/ingest/stats";
import type {
  BoxScoreRow,
  GameWithTeams,
  PipelineHealth,
  PlayEvent,
  ProviderMode,
  Team,
} from "@/lib/types";

const SCOREBOARD_TTL_MS = 5_000;
const DETAIL_TTL_MS = 8_000;
const TEAMS_TTL_MS = 10 * 60_000;
const HEALTH_TTL_MS = 30_000;
const DB_GAMES_TTL_MS = 45_000;
const GAME_PLAYERS_TTL_MS = 5 * 60_000;
const EMPTY_GAME_PLAYERS_TTL_MS = 15_000;
const PRIMARY_COOLDOWN_MS = 15 * 60_000;

interface CachedScoreboard {
  inputs: UpsertGameInput[];
  provider: ProviderMode;
  latencyMs: number;
  etag: string | null;
  fetchedAt: number;
}

interface CachedDetail {
  payload: ParsedBoxPayload;
  provider: ProviderMode;
  latencyMs: number;
  boxEtag: string | null;
  pbpEtag: string | null;
  fetchedAt: number;
}

interface PlayerIdentity {
  id: string;
  is_two_way: boolean;
  espn_player_id: number | null;
}

interface CachedGamePlayers {
  byEspnId: Map<number, PlayerIdentity>;
  byTeamAndName: Map<string, PlayerIdentity>;
  byName: Map<string, PlayerIdentity>;
  fetchedAt: number;
  isEmpty: boolean;
}

interface LiveEdgeStore {
  scoreboard: CachedScoreboard | null;
  scoreboardInFlight: Promise<CachedScoreboard | null> | null;
  details: Map<string, CachedDetail>;
  detailsInFlight: Map<string, Promise<CachedDetail | null>>;
  teams: { map: Map<string, Team>; fetchedAt: number } | null;
  health: { list: PipelineHealth[]; map: Map<string, PipelineHealth>; fetchedAt: number } | null;
  dbGames: { games: GameWithTeams[]; fetchedAt: number } | null;
  gamePlayers: Map<string, CachedGamePlayers>;
  primaryBlockedUntil: number;
}

const globalForLiveEdge = globalThis as unknown as {
  __courtWireLiveEdge?: LiveEdgeStore;
};

function getStore(): LiveEdgeStore {
  if (!globalForLiveEdge.__courtWireLiveEdge) {
    globalForLiveEdge.__courtWireLiveEdge = {
      scoreboard: null,
      scoreboardInFlight: null,
      details: new Map(),
      detailsInFlight: new Map(),
      teams: null,
      health: null,
      dbGames: null,
      gamePlayers: new Map(),
      primaryBlockedUntil: 0,
    };
  }
  return globalForLiveEdge.__courtWireLiveEdge;
}

export async function getCachedDbGames(repo: CourtWireRepository): Promise<GameWithTeams[]> {
  const store = getStore();
  const now = Date.now();
  if (store.dbGames && now - store.dbGames.fetchedAt < DB_GAMES_TTL_MS) {
    return store.dbGames.games;
  }
  const games = await repo.getGames(30).catch(() => [] as GameWithTeams[]);
  if (games.length > 0) {
    store.dbGames = { games, fetchedAt: now };
  }
  return games;
}

export async function getCachedHealthList(repo: CourtWireRepository): Promise<PipelineHealth[]> {
  const store = getStore();
  const now = Date.now();
  if (store.health && now - store.health.fetchedAt < HEALTH_TTL_MS) {
    return store.health.list;
  }
  const list = await repo.getAllPipelineHealth().catch(() => [] as PipelineHealth[]);
  const map = new Map(list.map((w) => [w.worker_name, w]));
  store.health = { list, map, fetchedAt: now };
  return list;
}

async function getCachedTeamsMap(repo: CourtWireRepository): Promise<Map<string, Team>> {
  const store = getStore();
  const now = Date.now();
  if (store.teams && now - store.teams.fetchedAt < TEAMS_TTL_MS) {
    return store.teams.map;
  }
  const teams = await repo.getTeams();
  const map = new Map(teams.map((t) => [t.id, t]));
  store.teams = { map, fetchedAt: now };
  return map;
}

async function getCachedHealthMap(repo: CourtWireRepository): Promise<Map<string, PipelineHealth>> {
  const store = getStore();
  const now = Date.now();
  if (store.health && now - store.health.fetchedAt < HEALTH_TTL_MS) {
    return store.health.map;
  }
  const list = await repo.getAllPipelineHealth().catch(() => [] as PipelineHealth[]);
  const map = new Map(list.map((w) => [w.worker_name, w]));
  store.health = { list, map, fetchedAt: now };
  return map;
}

function shouldSkipPrimary(
  workerName: "scoreboard" | "boxscore",
  healthMap: Map<string, PipelineHealth>,
): boolean {
  const store = getStore();
  const now = Date.now();
  if (store.primaryBlockedUntil > now) return true;
  const h = healthMap.get(workerName);
  if (
    h?.active_provider === "FALLBACK" &&
    h.fallback_until != null &&
    Date.parse(h.fallback_until) > now
  ) {
    return true;
  }
  return false;
}

async function getCachedPlayersForGame(
  gameId: string,
  repo: CourtWireRepository,
): Promise<CachedGamePlayers> {
  const store = getStore();
  const now = Date.now();
  const cached = store.gamePlayers.get(gameId);
  if (cached) {
    const ttl = cached.isEmpty ? EMPTY_GAME_PLAYERS_TTL_MS : GAME_PLAYERS_TTL_MS;
    if (now - cached.fetchedAt < ttl) {
      return cached;
    }
  }

  const rows = await repo.getBoxScoresForGame(gameId).catch(() => [] as BoxScoreRow[]);
  const byEspnId = new Map<number, PlayerIdentity>();
  const byTeamAndName = new Map<string, PlayerIdentity>();
  const byName = new Map<string, PlayerIdentity>();

  for (const r of rows) {
    const ident: PlayerIdentity = {
      id: r.player_id,
      is_two_way: Boolean(r.is_two_way),
      espn_player_id: r.espn_player_id ?? null,
    };
    if (r.espn_player_id != null) {
      byEspnId.set(r.espn_player_id, ident);
    }
    const norm = (r.player_name ?? "").trim().toLowerCase();
    if (norm) {
      byTeamAndName.set(`${r.team_id}:${norm}`, ident);
      if (!byName.has(norm)) byName.set(norm, ident);
    }
  }

  const entry: CachedGamePlayers = {
    byEspnId,
    byTeamAndName,
    byName,
    fetchedAt: now,
    isEmpty: rows.length === 0,
  };
  if (store.gamePlayers.size > 24) {
    store.gamePlayers.clear();
  }
  store.gamePlayers.set(gameId, entry);
  return entry;
}

export function buildSyntheticLivePlayerId(
  teamId: string,
  espnPlayerId: number | null | undefined,
  fullName: string,
): string {
  if (espnPlayerId != null && Number.isFinite(espnPlayerId) && espnPlayerId > 0) {
    return `live-espn-${espnPlayerId}`;
  }
  return `live-name-${teamId}-${encodeURIComponent(fullName.trim())}`;
}

export function parseSyntheticLivePlayerId(
  playerId: string,
): { espnPlayerId?: number; teamId?: string; fullName?: string } | null {
  if (!playerId.startsWith("live-")) return null;
  if (playerId.startsWith("live-espn-")) {
    const id = Number.parseInt(playerId.slice("live-espn-".length), 10);
    return Number.isFinite(id) && id > 0 ? { espnPlayerId: id } : null;
  }
  if (playerId.startsWith("live-name-")) {
    const rest = playerId.slice("live-name-".length);
    const sep = rest.indexOf("-");
    if (sep <= 0) return null;
    const teamId = rest.slice(0, sep);
    try {
      const fullName = decodeURIComponent(rest.slice(sep + 1)).trim();
      return fullName ? { teamId, fullName } : null;
    } catch {
      return null;
    }
  }
  return null;
}

function buildMatchupKey(gameDate: string, awayTeamId: string, homeTeamId: string): string {
  return `${gameDate}:${awayTeamId}:${homeTeamId}`;
}

export function buildGameSignature(game: Pick<
  GameWithTeams,
  | "status"
  | "period"
  | "game_clock"
  | "away_score"
  | "home_score"
  | "is_clutch"
  | "latest_play"
  | "linescore"
>): string {
  const awayQ = (game.linescore?.away ?? []).join(",");
  const homeQ = (game.linescore?.home ?? []).join(",");
  return `${game.status}|${game.period}|${game.game_clock}|${game.away_score}|${game.home_score}|${game.is_clutch ? 1 : 0}|${awayQ}/${homeQ}|${game.latest_play ?? ""}`;
}

export function buildDetailSignature(
  game: GameWithTeams,
  boxScores: BoxScoreRow[],
  plays: PlayEvent[],
): string {
  const lastPlay = plays[plays.length - 1];
  const playSig = lastPlay ? `${plays.length}:${lastPlay.id ?? ""}:${lastPlay.clock}:${lastPlay.text}` : "0";
  let statSum = 0;
  let minDigest = "";
  for (const r of boxScores) {
    statSum +=
      r.pts * 13 +
      r.reb * 7 +
      r.ast * 5 +
      r.stl * 3 +
      r.blk * 3 +
      r.tov * 2 +
      r.fgm +
      r.fga +
      r.fg3m +
      r.ftm +
      r.plus_minus;
    if (r.on_court) {
      minDigest += `${r.player_id}:${r.minutes}:${r.pts};`;
    }
  }
  return `${buildGameSignature(game)}||${playSig}||${boxScores.length}:${statSum}:${minDigest}`;
}

async function fetchScoreboardRaw(
  repo: CourtWireRepository,
): Promise<CachedScoreboard | null> {
  const store = getStore();
  const now = Date.now();
  if (store.scoreboard && now - store.scoreboard.fetchedAt < SCOREBOARD_TTL_MS) {
    return store.scoreboard;
  }
  // Never share I/O-backed Promises across concurrent requests in Cloudflare Workers isolates
  const allowInFlightShare = !isCloudflareRuntime();
  if (allowInFlightShare && store.scoreboardInFlight) {
    return store.scoreboardInFlight;
  }

  const task = (async (): Promise<CachedScoreboard | null> => {
    const healthMap = await getCachedHealthMap(repo);
    const skipPrimary = shouldSkipPrimary("scoreboard", healthMap);

    if (!skipPrimary) {
      const t0 = Date.now();
      try {
        const res = await fetchJsonWithEtag<NbaCdnScoreboardResponse>(
          "https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json",
          {
            etag: store.scoreboard?.provider === "PRIMARY" ? store.scoreboard.etag : null,
            timeoutMs: 3500,
          },
        );
        const latencyMs = Date.now() - t0;
        if (res.notModified && store.scoreboard) {
          const refreshed: CachedScoreboard = {
            ...store.scoreboard,
            latencyMs,
            etag: res.etag ?? store.scoreboard.etag,
            fetchedAt: Date.now(),
          };
          store.scoreboard = refreshed;
          return refreshed;
        }
        if (!res.notModified) {
          const inputs = parseNbaScoreboardResponse(res.data);
          if (inputs.length > 0) {
            const entry: CachedScoreboard = {
              inputs,
              provider: "PRIMARY",
              latencyMs,
              etag: res.etag,
              fetchedAt: Date.now(),
            };
            store.scoreboard = entry;
            return entry;
          }
        }
      } catch {
        store.primaryBlockedUntil = Date.now() + PRIMARY_COOLDOWN_MS;
      }
    }

    const t1 = Date.now();
    try {
      const espnPayload = await fetchJsonWithHeaders<EspnScoreboardResponse>(
        "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard",
        { timeoutMs: 4500 },
      );
      const inputs = parseEspnEvents(espnPayload);
      if (inputs.length > 0) {
        const entry: CachedScoreboard = {
          inputs,
          provider: "FALLBACK",
          latencyMs: Date.now() - t1,
          etag: null,
          fetchedAt: Date.now(),
        };
        store.scoreboard = entry;
        return entry;
      }
    } catch {
      // Return stale cache if available
    }

    return store.scoreboard;
  })().finally(() => {
    if (allowInFlightShare) {
      store.scoreboardInFlight = null;
    }
  });

  if (allowInFlightShare) {
    store.scoreboardInFlight = task;
  }
  return task;
}

export interface LiveEdgeScoreboardResult {
  games: GameWithTeams[];
  liveGames: GameWithTeams[];
  provider: ProviderMode;
  latencyMs: number;
  fetchedAt: number;
}

export async function fetchLiveEdgeScoreboard(
  repo: CourtWireRepository,
  baseGames?: GameWithTeams[],
): Promise<LiveEdgeScoreboardResult | null> {
  const raw = await fetchScoreboardRaw(repo);
  if (!raw || raw.inputs.length === 0) return null;

  const [teamsMap, dbGames] = await Promise.all([
    getCachedTeamsMap(repo),
    baseGames ? Promise.resolve(baseGames) : getCachedDbGames(repo),
  ]);

  const dbById = new Map<string, GameWithTeams>();
  const dbByMatchup = new Map<string, GameWithTeams>();
  for (const g of dbGames) {
    dbById.set(g.game_id, g);
    dbByMatchup.set(buildMatchupKey(g.game_date, g.away_team_id, g.home_team_id), g);
  }

  const nowIso = new Date(raw.fetchedAt).toISOString();
  const mergedById = new Map<string, GameWithTeams>();
  const matchedIds = new Set<string>();

  for (const inp of raw.inputs) {
    const existing =
      dbById.get(inp.game_id) ??
      dbByMatchup.get(buildMatchupKey(inp.game_date, inp.away_team_id, inp.home_team_id));
    const awayTeam = existing?.away_team ?? teamsMap.get(inp.away_team_id);
    const homeTeam = existing?.home_team ?? teamsMap.get(inp.home_team_id);
    if (!awayTeam || !homeTeam) continue;

    const canonicalId = existing?.game_id ?? inp.game_id;
    matchedIds.add(canonicalId);

    const merged: GameWithTeams = {
      game_id: canonicalId,
      espn_event_id: inp.espn_event_id ?? existing?.espn_event_id ?? null,
      season_stage: inp.season_stage ?? existing?.season_stage ?? "REGULAR",
      game_date: inp.game_date,
      start_time_utc: inp.start_time_utc,
      arena_name: inp.arena_name ?? existing?.arena_name ?? null,
      status: inp.status,
      period: inp.period,
      game_clock: inp.game_clock,
      shot_clock: inp.shot_clock ?? existing?.shot_clock ?? 24,
      is_clutch: inp.is_clutch,
      away_team_id: inp.away_team_id,
      home_team_id: inp.home_team_id,
      away_score: inp.away_score,
      home_score: inp.home_score,
      linescore:
        inp.linescore.away.length > 0 || inp.linescore.home.length > 0
          ? inp.linescore
          : (existing?.linescore ?? { away: [], home: [] }),
      lead_changes: existing?.lead_changes ?? 0,
      max_lead: existing?.max_lead ?? 0,
      lead_sparkline: existing?.lead_sparkline ?? [],
      latest_play: existing?.latest_play ?? null,
      updated_at: nowIso,
      away_team: awayTeam,
      home_team: homeTeam,
    };
    mergedById.set(canonicalId, merged);
  }

  for (const g of dbGames) {
    if (!matchedIds.has(g.game_id)) {
      mergedById.set(g.game_id, g);
    }
  }

  const statusRank = (status: GameWithTeams["status"]): number => {
    switch (status) {
      case "LIVE":
        return 0;
      case "HALFTIME":
        return 1;
      case "SCHEDULED":
        return 2;
      case "FINAL":
        return 3;
      default:
        return 4;
    }
  };

  const games = Array.from(mergedById.values()).sort((a, b) => {
    const sr = statusRank(a.status) - statusRank(b.status);
    if (sr !== 0) return sr;
    if (a.game_date !== b.game_date) return a.game_date > b.game_date ? -1 : 1;
    return a.start_time_utc < b.start_time_utc ? -1 : a.start_time_utc > b.start_time_utc ? 1 : 0;
  });

  const liveGames = games.filter((g) => g.status === "LIVE" || g.status === "HALFTIME");

  return {
    games,
    liveGames,
    provider: raw.provider,
    latencyMs: raw.latencyMs,
    fetchedAt: raw.fetchedAt,
  };
}

export interface LiveEdgeGameDetailResult {
  game: GameWithTeams;
  boxScores: BoxScoreRow[];
  plays: PlayEvent[];
  provider: ProviderMode;
  latencyMs: number;
  fetchedAt: number;
  signature: string;
}

async function fetchDetailRaw(
  game: GameWithTeams,
  repo: CourtWireRepository,
): Promise<CachedDetail | null> {
  const store = getStore();
  const now = Date.now();
  const existing = store.details.get(game.game_id);
  if (existing && now - existing.fetchedAt < DETAIL_TTL_MS) {
    return existing;
  }

  // Never share I/O-backed Promises across concurrent requests in Cloudflare Workers isolates
  const allowInFlightShare = !isCloudflareRuntime();
  const inFlight = allowInFlightShare ? store.detailsInFlight.get(game.game_id) : undefined;
  if (inFlight) return inFlight;

  const task = (async (): Promise<CachedDetail | null> => {
    const healthMap = await getCachedHealthMap(repo);
    const nbaIdCandidate = /^\d{10}$/.test(game.game_id) ? game.game_id : null;
    const espnId = game.espn_event_id || game.game_id.replace(/^espn_/, "");
    const skipPrimary = !nbaIdCandidate || shouldSkipPrimary("boxscore", healthMap);

    if (!skipPrimary && nbaIdCandidate) {
      const t0 = Date.now();
      try {
        const [boxRes, pbpRes] = await Promise.all([
          fetchJsonWithEtag<NbaCdnBoxScoreResponse>(
            `https://cdn.nba.com/static/json/liveData/boxscore/boxscore_${nbaIdCandidate}.json`,
            {
              etag: existing?.provider === "PRIMARY" ? existing.boxEtag : null,
              timeoutMs: 3500,
            },
          ),
          fetchJsonWithEtag<NbaCdnPbpResponse>(
            `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${nbaIdCandidate}.json`,
            {
              etag: existing?.provider === "PRIMARY" ? existing.pbpEtag : null,
              timeoutMs: 3500,
            },
          ).catch(() => ({ notModified: false as const, data: { game: { actions: [] } } as NbaCdnPbpResponse, etag: null })),
        ]);
        const latencyMs = Date.now() - t0;

        if (boxRes.notModified && existing) {
          if (pbpRes.notModified) {
            const refreshed: CachedDetail = {
              ...existing,
              latencyMs,
              fetchedAt: Date.now(),
            };
            store.details.set(game.game_id, refreshed);
            return refreshed;
          }
          const updatedPlays: PlayEvent[] = (pbpRes.data.game?.actions ?? []).map((a) => ({
            id: String(a.actionNumber ?? ""),
            period: parseIntSafe(a.period, 1),
            clock: normalizeNbaClock(a.clock),
            text: a.description ?? "",
            awayScore: parseIntSafe(a.scoreAway, 0),
            homeScore: parseIntSafe(a.scoreHome, 0),
            teamId: normalizeTeamCode(a.teamTricode),
          }));
          const refreshed: CachedDetail = {
            ...existing,
            payload: {
              ...existing.payload,
              plays: updatedPlays.length > 0 ? updatedPlays : existing.payload.plays,
            },
            latencyMs,
            pbpEtag: pbpRes.etag ?? existing.pbpEtag,
            fetchedAt: Date.now(),
          };
          store.details.set(game.game_id, refreshed);
          return refreshed;
        }

        if (!boxRes.notModified) {
          const pbpData: NbaCdnPbpResponse = pbpRes.notModified
            ? { game: { actions: [] } }
            : pbpRes.data;
          const payload = parseNbaBoxScorePayload(boxRes.data, pbpData, game);
          if (pbpRes.notModified && existing) {
            payload.plays = existing.payload.plays;
          }
          const entry: CachedDetail = {
            payload,
            provider: "PRIMARY",
            latencyMs,
            boxEtag: boxRes.etag,
            pbpEtag: pbpRes.etag ?? existing?.pbpEtag ?? null,
            fetchedAt: Date.now(),
          };
          if (store.details.size > 16) store.details.clear();
          store.details.set(game.game_id, entry);
          return entry;
        }
      } catch {
        store.primaryBlockedUntil = Date.now() + PRIMARY_COOLDOWN_MS;
      }
    }

    if (espnId && /^\d+$/.test(espnId)) {
      const t1 = Date.now();
      try {
        const summ = await fetchJsonWithHeaders<EspnSummaryResponse>(
          `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${espnId}`,
          { timeoutMs: 4500 },
        );
        const payload = parseEspnSummaryPayload(summ, game);
        if (payload.athletes.length > 0 || payload.plays.length > 0) {
          const entry: CachedDetail = {
            payload,
            provider: "FALLBACK",
            latencyMs: Date.now() - t1,
            boxEtag: null,
            pbpEtag: null,
            fetchedAt: Date.now(),
          };
          if (store.details.size > 16) store.details.clear();
          store.details.set(game.game_id, entry);
          return entry;
        }
      } catch {
        // Fallback to stale cache if present
      }
    }

    return existing ?? null;
  })().finally(() => {
    if (allowInFlightShare) {
      store.detailsInFlight.delete(game.game_id);
    }
  });

  if (allowInFlightShare) {
    store.detailsInFlight.set(game.game_id, task);
  }
  return task;
}

export async function fetchLiveEdgeGameDetail(
  game: GameWithTeams,
  repo: CourtWireRepository,
): Promise<LiveEdgeGameDetailResult | null> {
  if (game.status === "SCHEDULED" || game.status === "POSTPONED") {
    return null;
  }

  const [raw, playerLookup] = await Promise.all([
    fetchDetailRaw(game, repo),
    getCachedPlayersForGame(game.game_id, repo),
  ]);
  if (!raw) return null;

  const { payload } = raw;
  const nowIso = new Date(raw.fetchedAt).toISOString();
  const awayScore = payload.awayScore ?? game.away_score;
  const homeScore = payload.homeScore ?? game.home_score;
  const status = payload.status ?? game.status;
  const period = payload.period ?? game.period;
  const gameClock = payload.gameClock ?? game.game_clock;
  const timeline = summarizeTimeline(payload.plays, awayScore, homeScore);

  const enrichedGame: GameWithTeams = {
    ...game,
    status,
    period,
    game_clock: gameClock,
    is_clutch: computeIsClutch(status, period, gameClock, awayScore, homeScore),
    away_score: awayScore,
    home_score: homeScore,
    linescore: payload.linescore ?? game.linescore,
    lead_changes: timeline.leadChanges,
    max_lead: timeline.maxLead,
    lead_sparkline: timeline.sparkline.length > 0 ? timeline.sparkline : game.lead_sparkline,
    latest_play: timeline.latestPlay ?? game.latest_play,
    updated_at: nowIso,
  };

  const boxScores: BoxScoreRow[] = payload.athletes.map((a) => {
    const norm = a.fullName.trim().toLowerCase();
    const matched =
      (a.espnPlayerId != null ? playerLookup.byEspnId.get(a.espnPlayerId) : undefined) ??
      playerLookup.byTeamAndName.get(`${a.teamId}:${norm}`) ??
      playerLookup.byName.get(norm);
    const fallbackId = buildSyntheticLivePlayerId(a.teamId, a.espnPlayerId, a.fullName);
    return {
      game_id: game.game_id,
      player_id: matched?.id ?? fallbackId,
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
      updated_at: nowIso,
      player_name: a.fullName,
      jersey_number: a.jersey,
      position: a.position,
      is_two_way: matched?.is_two_way ?? false,
      espn_player_id: a.espnPlayerId ?? matched?.espn_player_id ?? null,
    };
  });

  boxScores.sort((a, b) => {
    if (a.team_id !== b.team_id) return a.team_id < b.team_id ? -1 : 1;
    if (a.is_starter !== b.is_starter) return a.is_starter ? -1 : 1;
    const aDnp = a.dnp_reason !== null ? 1 : 0;
    const bDnp = b.dnp_reason !== null ? 1 : 0;
    if (aDnp !== bDnp) return aDnp - bDnp;
    if (a.pts !== b.pts) return b.pts - a.pts;
    return (a.player_name ?? "").localeCompare(b.player_name ?? "");
  });

  const signature = buildDetailSignature(enrichedGame, boxScores, payload.plays);

  return {
    game: enrichedGame,
    boxScores,
    plays: payload.plays,
    provider: raw.provider,
    latencyMs: raw.latencyMs,
    fetchedAt: raw.fetchedAt,
    signature,
  };
}
