import { normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository } from "@/lib/db/repository";
import {
  aggregateFantasyRound,
  aggregateFantasySeason,
  computeDoubleTriple,
  computeEspnFpts,
  computeSleeperFpts,
  computeTeamRoundSchedule,
  computeYahooFpts,
  getFantasyRoundWindow,
  normalizePlayerKeyName,
  parseMinutesToDecimal,
} from "@/lib/fantasy/scoring";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import {
  detectNewlyFinalGames,
  loadTelemetrySyncState,
  syncPostGameSeasonAverages,
} from "@/lib/ingest/player-telemetry";
import { formatMinutes, parseIntSafe, parseMadeAttempted } from "@/lib/ingest/stats";
import type {
  BoxScoreRow,
  FantasyGameLog,
  FantasyRoundGame,
  FantasyRoundInfo,
  FantasyRoundPayload,
  FantasySeasonPayload,
  FantasySeasonStatRow,
  Game,
  GameStatus,
} from "@/lib/types";

interface EspnWeeklyScoreboardResponse {
  events?: Array<{
    id?: string;
    date?: string;
    competitions?: Array<{
      status?: {
        type?: {
          name?: string;
          state?: string;
          shortDetail?: string;
        };
      };
      competitors?: Array<{
        homeAway?: "home" | "away";
        score?: string;
        team?: {
          abbreviation?: string;
          displayName?: string;
        };
      }>;
    }>;
  }>;
}

interface EspnSummaryBoxResponse {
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
            position?: { abbreviation?: string };
          };
          starter?: boolean;
          didNotPlay?: boolean;
          stats?: string[];
        }>;
      }>;
    }>;
  };
}

function toEasternDate(isoUtc: string, fallbackYmd: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(isoUtc));
  } catch {
    return fallbackYmd;
  }
}

function mapEspnStatus(state?: string, name?: string, detail?: string): GameStatus {
  const upperName = (name ?? "").toUpperCase();
  const upperDetail = (detail ?? "").toUpperCase();
  if (upperName.includes("POSTPONED")) return "POSTPONED";
  if (upperName.includes("HALFTIME") || upperDetail.includes("HALFTIME")) return "HALFTIME";
  if (state === "in" || upperName.includes("IN_PROGRESS")) return "LIVE";
  if (state === "post" || upperName.includes("FINAL")) return "FINAL";
  return "SCHEDULED";
}

function parseEspnSummaryForRound(
  payload: EspnSummaryBoxResponse,
  roundGame: Omit<FantasyRoundGame, "updated_at">,
  espnIdToPlayerId: Map<number, string>,
  nameToPlayerId: Map<string, string>,
): Omit<FantasyGameLog, "updated_at">[] {
  const logs: Omit<FantasyGameLog, "updated_at">[] = [];
  const teamsArr = payload.boxscore?.players ?? [];

  for (const teamBlock of teamsArr) {
    const teamId =
      normalizeTeamCode(teamBlock.team?.abbreviation) ??
      normalizeTeamCode(teamBlock.team?.displayName);
    if (!teamId) continue;
    const opponentId =
      teamId === roundGame.away_team_id ? roundGame.home_team_id : roundGame.away_team_id;

    const statGroup = teamBlock.statistics?.[0];
    if (!statGroup) continue;
    const labels = (statGroup.labels ?? statGroup.keys ?? []).map((s) => s.toUpperCase());
    const idxOf = (...names: string[]) =>
      labels.findIndex((l) => names.some((n) => l === n || l.includes(n)));

    const iMin = idxOf("MIN");
    const iPts = idxOf("PTS");
    const iReb = idxOf("REB");
    const iAst = idxOf("AST");
    const iStl = idxOf("STL");
    const iBlk = idxOf("BLK");
    const iTov = idxOf("TO", "TOV");
    const iFg = idxOf("FG");
    const i3pt = idxOf("3PT", "3FG");
    const iFt = idxOf("FT");
    const iPm = idxOf("+/-", "PLUSMINUS");

    for (const ath of statGroup.athletes ?? []) {
      const fullName = ath.athlete?.displayName?.trim();
      if (!fullName || ath.didNotPlay) continue;
      const stats = ath.stats ?? [];
      if (stats.length === 0) continue;

      const getVal = (idx: number) => (idx >= 0 && idx < stats.length ? stats[idx] : undefined);
      const minutes = formatMinutes(getVal(iMin));
      const decMin = parseMinutesToDecimal(minutes);

      const pts = parseIntSafe(getVal(iPts), 0);
      const reb = parseIntSafe(getVal(iReb), 0);
      const ast = parseIntSafe(getVal(iAst), 0);
      const stl = parseIntSafe(getVal(iStl), 0);
      const blk = parseIntSafe(getVal(iBlk), 0);
      const tov = parseIntSafe(getVal(iTov), 0);
      const fg = parseMadeAttempted(getVal(iFg));
      const fg3 = parseMadeAttempted(getVal(i3pt));
      const ft = parseMadeAttempted(getVal(iFt));
      const plusMinus = parseIntSafe(getVal(iPm), 0);

      if (decMin <= 0 && pts === 0 && reb === 0 && ast === 0 && fg.attempted === 0) {
        continue;
      }

      const espnNumId = ath.athlete?.id ? Number.parseInt(ath.athlete.id, 10) : NaN;
      const hasEspnId = Number.isFinite(espnNumId);
      const normName = normalizePlayerKeyName(fullName);
      const playerKey = hasEspnId ? `espn:${espnNumId}` : `name:${normName}`;
      const matchedPlayerId =
        (hasEspnId ? espnIdToPlayerId.get(espnNumId) : undefined) ??
        nameToPlayerId.get(`${teamId}:${normName}`) ??
        nameToPlayerId.get(normName) ??
        null;

      const statLine = {
        pts,
        reb,
        ast,
        stl,
        blk,
        tov,
        fgm: fg.made,
        fga: fg.attempted,
        fg3m: fg3.made,
        ftm: ft.made,
        fta: ft.attempted,
      };
      const { dd, td } = computeDoubleTriple(statLine);

      logs.push({
        round_number: roundGame.round_number,
        game_id: roundGame.game_id,
        game_date: roundGame.game_date,
        player_key: playerKey,
        player_id: matchedPlayerId,
        player_name: fullName,
        team_id: teamId,
        opponent_id: opponentId,
        position: ath.athlete?.position?.abbreviation ?? null,
        is_starter: Boolean(ath.starter),
        minutes,
        pts,
        reb,
        ast,
        stl,
        blk,
        tov,
        fgm: fg.made,
        fga: fg.attempted,
        fg3m: fg3.made,
        fg3a: fg3.attempted,
        ftm: ft.made,
        fta: ft.attempted,
        plus_minus: plusMinus,
        dd,
        td,
        fpts_yahoo: computeYahooFpts(statLine),
        fpts_espn: computeEspnFpts(statLine),
        fpts_sleeper: computeSleeperFpts(statLine, dd, td),
      });
    }
  }

  return logs;
}

export async function ingestFantasyRound(
  roundOffset = 0,
  repo: CourtWireRepository = getRepo(),
  options?: { force?: boolean },
): Promise<{
  round: FantasyRoundInfo;
  gamesCount: number;
  logsCount: number;
  fetchedBoxCount: number;
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
}> {
  const round = getFantasyRoundWindow(roundOffset);

  const result = await executeWithCircuitBreaker<{
    games: Omit<FantasyRoundGame, "updated_at">[];
    logs: Omit<FantasyGameLog, "updated_at">[];
    fetchedBoxCount: number;
  }>({
    workerName: "fantasy_round",
    repo,
    bypassFallback: Boolean(options?.force),
    primary: async () => {
      const settledBoards = await Promise.allSettled(
        round.dates.map(async (ymd) => {
          const compact = ymd.replace(/-/g, "");
          const payload = await fetchJsonWithHeaders<EspnWeeklyScoreboardResponse>(
            `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${compact}`,
            { timeoutMs: 8000 },
          );
          return { ymd, events: payload.events ?? [] };
        }),
      );

      const roundGames: Omit<FantasyRoundGame, "updated_at">[] = [];
      const seenGameIds = new Set<string>();

      for (const s of settledBoards) {
        if (s.status !== "fulfilled") continue;
        for (const ev of s.value.events) {
          if (!ev.id) continue;
          const comp = ev.competitions?.[0];
          const awayComp = comp?.competitors?.find((c) => c.homeAway === "away");
          const homeComp = comp?.competitors?.find((c) => c.homeAway === "home");
          const awayId =
            normalizeTeamCode(awayComp?.team?.abbreviation) ??
            normalizeTeamCode(awayComp?.team?.displayName);
          const homeId =
            normalizeTeamCode(homeComp?.team?.abbreviation) ??
            normalizeTeamCode(homeComp?.team?.displayName);
          if (!awayId || !homeId) continue;

          const gameId = `espn_${ev.id}`;
          if (seenGameIds.has(gameId)) continue;
          seenGameIds.add(gameId);

          const startUtc = ev.date ?? `${s.value.ymd}T00:00:00Z`;
          const gameDateEt = toEasternDate(startUtc, s.value.ymd);
          const effectiveDate =
            gameDateEt >= round.start_date && gameDateEt <= round.end_date
              ? gameDateEt
              : s.value.ymd;

          const status = mapEspnStatus(
            comp?.status?.type?.state,
            comp?.status?.type?.name,
            comp?.status?.type?.shortDetail,
          );

          roundGames.push({
            round_number: round.round_number,
            game_id: gameId,
            espn_event_id: String(ev.id),
            game_date: effectiveDate,
            start_time_utc: startUtc,
            status,
            away_team_id: awayId,
            home_team_id: homeId,
            away_score: status === "SCHEDULED" ? 0 : parseIntSafe(awayComp?.score, 0),
            home_score: status === "SCHEDULED" ? 0 : parseIntSafe(homeComp?.score, 0),
          });
        }
      }

      const cachedFinalIds = new Set(await repo.getCachedFantasyFinalGameIds(round.round_number));
      const gamesNeedingBox = roundGames.filter(
        (g) =>
          g.status === "LIVE" ||
          g.status === "HALFTIME" ||
          (g.status === "FINAL" && !cachedFinalIds.has(g.game_id)),
      );

      const allPlayers = await repo.getAllPlayers();
      const espnIdToPlayerId = new Map<number, string>();
      const nameToPlayerId = new Map<string, string>();
      for (const p of allPlayers) {
        if (p.espn_player_id) espnIdToPlayerId.set(p.espn_player_id, p.id);
        const norm = normalizePlayerKeyName(p.full_name);
        if (p.team_id) nameToPlayerId.set(`${p.team_id}:${norm}`, p.id);
        if (!nameToPlayerId.has(norm)) nameToPlayerId.set(norm, p.id);
      }

      const newLogs: Omit<FantasyGameLog, "updated_at">[] = [];
      for (let i = 0; i < gamesNeedingBox.length; i += 8) {
        const batch = gamesNeedingBox.slice(i, i + 8);
        const settledSummaries = await Promise.allSettled(
          batch.map(async (rg) => {
            const summary = await fetchJsonWithHeaders<EspnSummaryBoxResponse>(
              `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=${encodeURIComponent(rg.espn_event_id)}`,
              { timeoutMs: 8000 },
            );
            return parseEspnSummaryForRound(summary, rg, espnIdToPlayerId, nameToPlayerId);
          }),
        );
        for (const r of settledSummaries) {
          if (r.status === "fulfilled") newLogs.push(...r.value);
        }
      }

      return {
        games: roundGames,
        logs: newLogs,
        fetchedBoxCount: gamesNeedingBox.length,
      };
    },
    fallback: async () => {
      const cachedGames = await repo.getFantasyRoundGames(round.round_number);
      const cachedLogs = await repo.getFantasyRoundLogs(round.round_number);
      if (cachedGames.length > 0) {
        return { games: cachedGames, logs: cachedLogs, fetchedBoxCount: 0 };
      }

      // Build minimal fallback from main local DB games/boxScores within this round window
      const localGames = (await repo.getGames(30)).filter(
        (g) => g.game_date >= round.start_date && g.game_date <= round.end_date,
      );
      const games: Omit<FantasyRoundGame, "updated_at">[] = localGames.map((g) => ({
        round_number: round.round_number,
        game_id: g.espn_event_id ? `espn_${g.espn_event_id}` : g.game_id,
        espn_event_id: g.espn_event_id ?? g.game_id,
        game_date: g.game_date,
        start_time_utc: g.start_time_utc,
        status: g.status,
        away_team_id: g.away_team_id,
        home_team_id: g.home_team_id,
        away_score: g.away_score,
        home_score: g.home_score,
      }));
      return { games, logs: [], fetchedBoxCount: 0 };
    },
    validate: (d) => Array.isArray(d.games) && d.games.length > 0,
  });

  if (result.data.games.length > 0) {
    await repo.upsertFantasyRoundGames(result.data.games);
  }
  if (result.data.logs.length > 0) {
    await repo.upsertFantasyRoundLogs(result.data.logs);
  }

  const storedLogs = await repo.getFantasyRoundLogs(round.round_number);
  const storedGames = await repo.getFantasyRoundGames(round.round_number);

  return {
    round,
    gamesCount: storedGames.length,
    logsCount: storedLogs.length,
    fetchedBoxCount: result.data.fetchedBoxCount,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}

export async function syncBoxScoresToCurrentFantasyRound(
  game: Game,
  rows: BoxScoreRow[],
  repo: CourtWireRepository = getRepo(),
): Promise<void> {
  const round = getFantasyRoundWindow(0);
  if (game.game_date < round.start_date || game.game_date > round.end_date) {
    return;
  }

  const roundGameId = game.espn_event_id ? `espn_${game.espn_event_id}` : game.game_id;
  await repo.upsertFantasyRoundGames([
    {
      round_number: round.round_number,
      game_id: roundGameId,
      espn_event_id: game.espn_event_id ?? game.game_id,
      game_date: game.game_date,
      start_time_utc: game.start_time_utc,
      status: game.status,
      away_team_id: game.away_team_id,
      home_team_id: game.home_team_id,
      away_score: game.away_score,
      home_score: game.home_score,
    },
  ]);

  const logInputs: Omit<FantasyGameLog, "updated_at">[] = [];
  for (const r of rows) {
    if (r.dnp_reason) continue;
    const decMin = parseMinutesToDecimal(r.minutes);
    if (decMin <= 0 && r.pts === 0 && r.reb === 0 && r.ast === 0 && r.fga === 0) {
      continue;
    }

    const name = r.player_name?.trim() || "NBA Player";
    const playerKey = r.espn_player_id
      ? `espn:${r.espn_player_id}`
      : `name:${normalizePlayerKeyName(name)}`;
    const opponentId = r.team_id === game.away_team_id ? game.home_team_id : game.away_team_id;
    const statLine = {
      pts: r.pts,
      reb: r.reb,
      ast: r.ast,
      stl: r.stl,
      blk: r.blk,
      tov: r.tov,
      fgm: r.fgm,
      fga: r.fga,
      fg3m: r.fg3m,
      ftm: r.ftm,
      fta: r.fta,
    };
    const { dd, td } = computeDoubleTriple(statLine);

    logInputs.push({
      round_number: round.round_number,
      game_id: roundGameId,
      game_date: game.game_date,
      player_key: playerKey,
      player_id: r.player_id,
      player_name: name,
      team_id: r.team_id,
      opponent_id: opponentId,
      position: r.position ?? null,
      is_starter: r.is_starter,
      minutes: r.minutes,
      pts: r.pts,
      reb: r.reb,
      ast: r.ast,
      stl: r.stl,
      blk: r.blk,
      tov: r.tov,
      fgm: r.fgm,
      fga: r.fga,
      fg3m: r.fg3m,
      fg3a: r.fg3a,
      ftm: r.ftm,
      fta: r.fta,
      plus_minus: r.plus_minus,
      dd,
      td,
      fpts_yahoo: computeYahooFpts(statLine),
      fpts_espn: computeEspnFpts(statLine),
      fpts_sleeper: computeSleeperFpts(statLine, dd, td),
    });
  }

  if (logInputs.length > 0) {
    await repo.upsertFantasyRoundLogs(logInputs);
  }
}

export async function buildFantasyRoundPayload(
  roundOffset = 0,
  options?: {
    forceRefresh?: boolean;
    dayFilter?: string | null;
    repo?: CourtWireRepository;
  },
): Promise<FantasyRoundPayload> {
  const repo = options?.repo ?? getRepo();
  const safeOffset = roundOffset < 0 ? -1 : roundOffset > 0 ? 1 : 0;
  const round = getFantasyRoundWindow(safeOffset);

  let [games, logs] = await Promise.all([
    repo.getFantasyRoundGames(round.round_number),
    repo.getFantasyRoundLogs(round.round_number),
  ]);

  const loggedGameIds = new Set(logs.map((l) => l.game_id));
  const missingPlayedBox = games.some(
    (g) => (g.status === "FINAL" || g.status === "LIVE" || g.status === "HALFTIME") && !loggedGameIds.has(g.game_id),
  );
  const nowMs = Date.now();
  const hasStaleLiveGame = games.some(
    (g) =>
      (g.status === "LIVE" || g.status === "HALFTIME") &&
      nowMs - Date.parse(g.updated_at || "0") > 45_000,
  );

  if (options?.forceRefresh || games.length === 0 || missingPlayedBox || hasStaleLiveGame) {
    await ingestFantasyRound(safeOffset, repo, { force: Boolean(options?.forceRefresh) }).catch(() => null);
    [games, logs] = await Promise.all([
      repo.getFantasyRoundGames(round.round_number),
      repo.getFantasyRoundLogs(round.round_number),
    ]);
  }

  const [teams, injuries, health] = await Promise.all([
    repo.getTeams(),
    repo.getInjuries({ limit: 500 }),
    repo.getPipelineHealth("fantasy_round"),
  ]);

  const validDay =
    options?.dayFilter && round.dates.includes(options.dayFilter) ? options.dayFilter : null;

  const team_schedule = computeTeamRoundSchedule(games, teams);
  const players = aggregateFantasyRound(logs, games, teams, injuries, validDay);

  return {
    round,
    generated_at: new Date().toISOString(),
    total_games: games.length,
    completed_games: games.filter((g) => g.status === "FINAL").length,
    live_games: games.filter((g) => g.status === "LIVE" || g.status === "HALFTIME").length,
    remaining_games: games.filter((g) => g.status === "SCHEDULED" || g.status === "POSTPONED").length,
    active_provider: health?.active_provider ?? "PRIMARY",
    latency_ms: health?.last_latency_ms ?? 0,
    team_schedule,
    players,
  };
}

export const CURRENT_NBA_SEASON = "2026-27";

interface EspnByAthleteResponse {
  pagination?: { count?: number; limit?: number; page?: number; pages?: number };
  categories?: Array<{ name?: string; names?: string[] }>;
  athletes?: Array<{
    athlete?: {
      id?: string;
      displayName?: string;
      teamShortName?: string;
      teamName?: string;
      teams?: Array<{ abbreviation?: string; displayName?: string }>;
      position?: { abbreviation?: string };
    };
    categories?: Array<{ name?: string; values?: number[] }>;
  }>;
}

interface NbaLeagueDashStatsResponse {
  resultSets?: Array<{
    name?: string;
    headers?: string[];
    rowSet?: Array<Array<string | number | null>>;
  }>;
}

function roundSeason1(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 10) / 10 : 0;
}

export async function ingestFantasySeason(
  repo: CourtWireRepository = getRepo(),
  options?: { force?: boolean },
): Promise<{
  season: string;
  playersCount: number;
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
}> {
  const result = await executeWithCircuitBreaker<Omit<FantasySeasonStatRow, "updated_at">[]>({
    workerName: "fantasy_season",
    repo,
    bypassFallback: Boolean(options?.force),
    primary: async () => {
      const baseUrl =
        "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&limit=500&sort=offensive.avgPoints:desc";

      const firstPage = await fetchJsonWithHeaders<EspnByAthleteResponse>(`${baseUrl}&page=1`, {
        timeoutMs: 10_000,
      });

      const pagesTotal = Math.max(1, Math.min(5, firstPage.pagination?.pages ?? 1));
      const allPages = [firstPage];
      if (pagesTotal > 1) {
        const rest = await Promise.all(
          Array.from({ length: pagesTotal - 1 }, (_, i) =>
            fetchJsonWithHeaders<EspnByAthleteResponse>(`${baseUrl}&page=${i + 2}`, {
              timeoutMs: 10_000,
            }),
          ),
        );
        allPages.push(...rest);
      }

      const [allPlayers, existingSeason] = await Promise.all([
        repo.getAllPlayers(),
        repo.getFantasySeasonStats(CURRENT_NBA_SEASON),
      ]);
      const espnIdToPlayerId = new Map<number, string>();
      const nameToPlayerId = new Map<string, string>();
      const playerIdToPos = new Map<string, string>();
      for (const p of allPlayers) {
        if (p.espn_player_id) espnIdToPlayerId.set(p.espn_player_id, p.id);
        const norm = normalizePlayerKeyName(p.full_name);
        if (p.team_id) nameToPlayerId.set(`${p.team_id}:${norm}`, p.id);
        if (!nameToPlayerId.has(norm)) nameToPlayerId.set(norm, p.id);
        if (p.position) playerIdToPos.set(p.id, p.position);
      }
      const existingByKey = new Map(existingSeason.map((r) => [r.player_key, r]));

      const byKey = new Map<string, Omit<FantasySeasonStatRow, "updated_at">>();

      for (const page of allPages) {
        const schemaByCat = new Map<string, Map<string, number>>();
        for (const catSchema of page.categories ?? []) {
          if (!catSchema.name || !catSchema.names) continue;
          const idxMap = new Map<string, number>();
          catSchema.names.forEach((n, idx) => idxMap.set(n, idx));
          schemaByCat.set(catSchema.name, idxMap);
        }

        const getStat = (
          athCats: Array<{ name?: string; values?: number[] }> | undefined,
          catName: string,
          statName: string,
        ): number => {
          const block = athCats?.find((c) => c.name === catName);
          const idx = schemaByCat.get(catName)?.get(statName);
          if (!block?.values || idx === undefined || idx < 0 || idx >= block.values.length) {
            return 0;
          }
          const val = Number(block.values[idx]);
          return Number.isFinite(val) ? val : 0;
        };

        for (const row of page.athletes ?? []) {
          const ath = row.athlete;
          const fullName = ath?.displayName?.trim();
          if (!ath || !fullName) continue;

          const gp = Math.round(getStat(row.categories, "general", "gamesPlayed"));
          if (gp <= 0) continue;

          const rawTeam =
            ath.teams?.[ath.teams.length - 1]?.abbreviation ??
            ath.teamShortName ??
            ath.teamName;
          const teamId = normalizeTeamCode(rawTeam);
          if (!teamId) continue;

          const espnNumId = ath.id ? Number.parseInt(ath.id, 10) : NaN;
          const hasEspnId = Number.isFinite(espnNumId);
          const normName = normalizePlayerKeyName(fullName);
          const playerKey = hasEspnId ? `espn:${espnNumId}` : `name:${normName}`;
          const matchedPlayerId =
            (hasEspnId ? espnIdToPlayerId.get(espnNumId) : undefined) ??
            nameToPlayerId.get(`${teamId}:${normName}`) ??
            nameToPlayerId.get(normName) ??
            null;

          const prev = existingByKey.get(playerKey);
          const avgMinRaw = getStat(row.categories, "general", "avgMinutes");
          const totalMinRaw = getStat(row.categories, "general", "minutes");
          const totalMin = roundSeason1(totalMinRaw > 0 ? totalMinRaw : avgMinRaw * gp);
          const avgMin = roundSeason1(avgMinRaw > 0 ? avgMinRaw : totalMin / gp);

          const pts = Math.round(getStat(row.categories, "offensive", "points"));
          const reb = Math.round(getStat(row.categories, "general", "rebounds"));
          const ast = Math.round(getStat(row.categories, "offensive", "assists"));
          const stl = Math.round(getStat(row.categories, "defensive", "steals"));
          const blk = Math.round(getStat(row.categories, "defensive", "blocks"));
          const tov = Math.round(getStat(row.categories, "offensive", "turnovers"));
          const fgm = Math.round(getStat(row.categories, "offensive", "fieldGoalsMade"));
          const fga = Math.round(getStat(row.categories, "offensive", "fieldGoalsAttempted"));
          const fg3m = Math.round(
            getStat(row.categories, "offensive", "threePointFieldGoalsMade"),
          );
          const fg3a = Math.round(
            getStat(row.categories, "offensive", "threePointFieldGoalsAttempted"),
          );
          const ftm = Math.round(getStat(row.categories, "offensive", "freeThrowsMade"));
          const fta = Math.round(getStat(row.categories, "offensive", "freeThrowsAttempted"));
          const dd = Math.round(getStat(row.categories, "general", "doubleDouble"));
          const td = Math.round(getStat(row.categories, "general", "tripleDouble"));

          const totals = { pts, reb, ast, stl, blk, tov, fgm, fga, fg3m, ftm, fta };
          const pos =
            ath.position?.abbreviation ??
            (matchedPlayerId ? playerIdToPos.get(matchedPlayerId) : null) ??
            prev?.position ??
            null;

          byKey.set(playerKey, {
            season: CURRENT_NBA_SEASON,
            player_key: playerKey,
            player_id: matchedPlayerId,
            espn_player_id: hasEspnId ? espnNumId : null,
            player_name: fullName,
            team_id: teamId,
            position: pos,
            gp,
            total_min: totalMin,
            avg_min: avgMin,
            pts,
            reb,
            ast,
            stl,
            blk,
            tov,
            fgm,
            fga,
            fg3m,
            fg3a,
            ftm,
            fta,
            dd,
            td,
            fpts_yahoo: computeYahooFpts(totals),
            fpts_espn: computeEspnFpts(totals),
            fpts_sleeper: computeSleeperFpts(totals, dd, td),
          });
        }
      }

      const rows = Array.from(byKey.values());
      if (rows.length > 0) {
        await repo.upsertFantasySeasonStats(rows);
      }
      return rows;
    },
    fallback: async () => {
      try {
        const nbaUrl =
          "https://stats.nba.com/stats/leaguedashplayerstats?MeasureType=Base&PerMode=Totals&PlusMinus=N&PaceAdjust=N&Rank=N&LeagueID=00&Season=2026-27&SeasonType=Regular+Season&PORound=0&Outcome=&Location=&Month=0&SeasonSegment=&DateFrom=&DateTo=&OpponentTeamID=0&VsConference=&VsDivision=&GameSegment=&Period=0&ShotClockRange=&LastNGames=0";
        const payload = await fetchJsonWithHeaders<NbaLeagueDashStatsResponse>(nbaUrl, {
          timeoutMs: 10_000,
        });
        const rs = payload.resultSets?.[0];
        const headers = rs?.headers ?? [];
        const rowSet = rs?.rowSet ?? [];
        const idxOf = (col: string) => headers.indexOf(col);

        const iPlayerId = idxOf("PLAYER_ID");
        const iPlayerName = idxOf("PLAYER_NAME");
        const iTeam = idxOf("TEAM_ABBREVIATION");
        const iGp = idxOf("GP");
        const iMin = idxOf("MIN");
        const iPts = idxOf("PTS");
        const iReb = idxOf("REB");
        const iAst = idxOf("AST");
        const iStl = idxOf("STL");
        const iBlk = idxOf("BLK");
        const iTov = idxOf("TOV");
        const iFgm = idxOf("FGM");
        const iFga = idxOf("FGA");
        const iFg3m = idxOf("FG3M");
        const iFg3a = idxOf("FG3A");
        const iFtm = idxOf("FTM");
        const iFta = idxOf("FTA");
        const iDd = idxOf("DD2");
        const iTd = idxOf("TD3");

        if (iPlayerName >= 0 && rowSet.length > 0) {
          const allPlayers = await repo.getAllPlayers();
          const nbaIdToPlayer = new Map<number, (typeof allPlayers)[number]>();
          const nameToPlayer = new Map<string, (typeof allPlayers)[number]>();
          for (const p of allPlayers) {
            if (p.nba_player_id) nbaIdToPlayer.set(p.nba_player_id, p);
            const norm = normalizePlayerKeyName(p.full_name);
            if (p.team_id) nameToPlayer.set(`${p.team_id}:${norm}`, p);
            if (!nameToPlayer.has(norm)) nameToPlayer.set(norm, p);
          }

          const byKey = new Map<string, Omit<FantasySeasonStatRow, "updated_at">>();
          for (const r of rowSet) {
            const fullName = String(r[iPlayerName] ?? "").trim();
            if (!fullName) continue;
            const gp = Math.round(Number(r[iGp] ?? 0));
            if (!Number.isFinite(gp) || gp <= 0) continue;

            const teamId = normalizeTeamCode(String(r[iTeam] ?? ""));
            if (!teamId) continue;

            const nbaId = iPlayerId >= 0 ? Number(r[iPlayerId]) : NaN;
            const normName = normalizePlayerKeyName(fullName);
            const matched =
              (Number.isFinite(nbaId) ? nbaIdToPlayer.get(nbaId) : undefined) ??
              nameToPlayer.get(`${teamId}:${normName}`) ??
              nameToPlayer.get(normName);

            const playerKey = matched?.espn_player_id
              ? `espn:${matched.espn_player_id}`
              : Number.isFinite(nbaId)
                ? `nba:${nbaId}`
                : `name:${normName}`;

            const rawMin = Number(r[iMin] ?? 0);
            const totalMin = roundSeason1(Number.isFinite(rawMin) ? rawMin : 0);
            const avgMin = roundSeason1(gp > 0 ? totalMin / gp : 0);

            const numAt = (idx: number) => {
              if (idx < 0) return 0;
              const v = Number(r[idx] ?? 0);
              return Number.isFinite(v) ? Math.round(v) : 0;
            };

            const pts = numAt(iPts);
            const reb = numAt(iReb);
            const ast = numAt(iAst);
            const stl = numAt(iStl);
            const blk = numAt(iBlk);
            const tov = numAt(iTov);
            const fgm = numAt(iFgm);
            const fga = numAt(iFga);
            const fg3m = numAt(iFg3m);
            const fg3a = numAt(iFg3a);
            const ftm = numAt(iFtm);
            const fta = numAt(iFta);
            const dd = numAt(iDd);
            const td = numAt(iTd);
            const totals = { pts, reb, ast, stl, blk, tov, fgm, fga, fg3m, ftm, fta };

            byKey.set(playerKey, {
              season: CURRENT_NBA_SEASON,
              player_key: playerKey,
              player_id: matched?.id ?? null,
              espn_player_id: matched?.espn_player_id ?? null,
              player_name: fullName,
              team_id: teamId,
              position: matched?.position ?? null,
              gp,
              total_min: totalMin,
              avg_min: avgMin,
              pts,
              reb,
              ast,
              stl,
              blk,
              tov,
              fgm,
              fga,
              fg3m,
              fg3a,
              ftm,
              fta,
              dd,
              td,
              fpts_yahoo: computeYahooFpts(totals),
              fpts_espn: computeEspnFpts(totals),
              fpts_sleeper: computeSleeperFpts(totals, dd, td),
            });
          }

          const rows = Array.from(byKey.values());
          if (rows.length > 0) {
            await repo.upsertFantasySeasonStats(rows);
            return rows;
          }
        }
      } catch {
        // Fall through to cached DB rows
      }
      return repo.getFantasySeasonStats(CURRENT_NBA_SEASON);
    },
    validate: (rows) => Array.isArray(rows) && rows.length > 0,
  });

  return {
    season: CURRENT_NBA_SEASON,
    playersCount: result.data.length,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}

export async function buildFantasySeasonPayload(options?: {
  forceRefresh?: boolean;
  repo?: CourtWireRepository;
}): Promise<FantasySeasonPayload> {
  const repo = options?.repo ?? getRepo();
  let rows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);

  if (options?.forceRefresh) {
    await syncPostGameSeasonAverages(repo, { force: true }).catch(() => null);
    rows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);
  } else if (rows.length === 0) {
    await syncPostGameSeasonAverages(repo, { syncIfEmpty: true }).catch(() => null);
    rows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);
  } else {
    const [games, syncState] = await Promise.all([
      repo.getGames(30),
      loadTelemetrySyncState(repo),
    ]);
    const newlyFinal = detectNewlyFinalGames(games, syncState.finalizedGameIds);
    if (newlyFinal.length > 0) {
      await syncPostGameSeasonAverages(repo, { games }).catch(() => null);
      rows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);
    }
  }

  const [teams, injuries, health] = await Promise.all([
    repo.getTeams(),
    repo.getInjuries({ limit: 500 }),
    repo.getPipelineHealth("fantasy_season"),
  ]);

  const players = aggregateFantasySeason(rows, teams, injuries);
  const outCount = players.filter((p) => p.injury_status === "OUT").length;

  return {
    season: CURRENT_NBA_SEASON,
    generated_at: new Date().toISOString(),
    total_players: players.length,
    active_healthy_count: players.length - outCount,
    out_count: outCount,
    active_provider: health?.active_provider ?? "PRIMARY",
    latency_ms: health?.last_latency_ms ?? 0,
    players,
  };
}
