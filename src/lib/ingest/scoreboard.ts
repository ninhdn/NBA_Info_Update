import { normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository, UpsertGameInput } from "@/lib/db/repository";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import { computeIsClutch, normalizeNbaClock, parseIntSafe } from "@/lib/ingest/stats";
import type { Game, GameStatus } from "@/lib/types";

export interface NbaCdnScoreboardResponse {
  scoreboard?: {
    gameDate?: string;
    games?: Array<{
      gameId: string;
      gameCode?: string;
      gameStatus?: number; // 1=scheduled, 2=live, 3=final
      gameStatusText?: string;
      period?: number;
      gameClock?: string;
      gameTimeUTC?: string;
      arena?: { arenaName?: string };
      awayTeam?: {
        teamTricode?: string;
        score?: number;
        periods?: Array<{ score?: number }>;
      };
      homeTeam?: {
        teamTricode?: string;
        score?: number;
        periods?: Array<{ score?: number }>;
      };
    }>;
  };
}

export interface EspnScoreboardResponse {
  day?: { date?: string };
  events?: Array<{
    id: string;
    date?: string;
    season?: { slug?: string };
    competitions?: Array<{
      venue?: { fullName?: string };
      status?: {
        clock?: number;
        displayClock?: string;
        period?: number;
        type?: {
          name?: string;
          state?: string;
          detail?: string;
          shortDetail?: string;
        };
      };
      competitors?: Array<{
        homeAway?: "home" | "away";
        score?: string;
        linescores?: Array<{ value?: number }>;
        team?: {
          abbreviation?: string;
          displayName?: string;
        };
      }>;
    }>;
  }>;
}

function nthSundayUtcMs(year: number, monthZeroBased: number, nth: number, utcHour: number): number {
  const firstDayDow = new Date(Date.UTC(year, monthZeroBased, 1)).getUTCDay();
  const firstSundayDate = 1 + ((7 - firstDayDow) % 7);
  const targetDate = firstSundayDate + (nth - 1) * 7;
  return Date.UTC(year, monthZeroBased, targetDate, utcHour, 0, 0, 0);
}

/**
 * Pure-integer America/New_York date string (YYYY-MM-DD).
 * Avoids Intl.DateTimeFormat ICU timezone initialization (~24ms CPU on cold Workers isolates).
 */
function toEasternDateString(isoUtc: string): string {
  const ts = Date.parse(isoUtc);
  if (!Number.isFinite(ts)) {
    return isoUtc.slice(0, 10);
  }
  const utcYear = new Date(ts).getUTCFullYear();
  // US Eastern DST: 2nd Sunday of March 02:00 EST (07:00 UTC) -> 1st Sunday of November 02:00 EDT (06:00 UTC)
  const dstStart = nthSundayUtcMs(utcYear, 2, 2, 7);
  const dstEnd = nthSundayUtcMs(utcYear, 10, 1, 6);
  const offsetHours = ts >= dstStart && ts < dstEnd ? -4 : -5;
  const eastern = new Date(ts + offsetHours * 3600_000);
  const y = eastern.getUTCFullYear();
  const m = String(eastern.getUTCMonth() + 1).padStart(2, "0");
  const d = String(eastern.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftDateYmd(daysOffset: number): string {
  const dt = new Date(Date.now() + daysOffset * 86400 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function mapEspnStatus(state?: string, typeName?: string, detail?: string): GameStatus {
  const upperName = (typeName ?? "").toUpperCase();
  const upperDetail = (detail ?? "").toUpperCase();
  if (upperName.includes("POSTPONED")) return "POSTPONED";
  if (upperName.includes("HALFTIME") || upperDetail.includes("HALFTIME")) return "HALFTIME";
  if (state === "in" || upperName.includes("IN_PROGRESS")) return "LIVE";
  if (state === "post" || upperName.includes("FINAL")) return "FINAL";
  return "SCHEDULED";
}

export function parseEspnEvents(payload: EspnScoreboardResponse): UpsertGameInput[] {
  const out: UpsertGameInput[] = [];
  for (const ev of payload.events ?? []) {
    const comp = ev.competitions?.[0];
    if (!comp) continue;
    const awayComp = comp.competitors?.find((c) => c.homeAway === "away");
    const homeComp = comp.competitors?.find((c) => c.homeAway === "home");
    if (!awayComp || !homeComp) continue;

    const awayId =
      normalizeTeamCode(awayComp.team?.abbreviation) ??
      normalizeTeamCode(awayComp.team?.displayName);
    const homeId =
      normalizeTeamCode(homeComp.team?.abbreviation) ??
      normalizeTeamCode(homeComp.team?.displayName);
    if (!awayId || !homeId) continue;

    const status = mapEspnStatus(
      comp.status?.type?.state,
      comp.status?.type?.name,
      comp.status?.type?.shortDetail,
    );
    const period = parseIntSafe(comp.status?.period, 0);
    const gameClock =
      status === "SCHEDULED"
        ? "12:00"
        : status === "FINAL"
          ? "0:00"
          : normalizeNbaClock(comp.status?.displayClock ?? "12:00");
    const awayScore = status === "SCHEDULED" ? 0 : parseIntSafe(awayComp.score, 0);
    const homeScore = status === "SCHEDULED" ? 0 : parseIntSafe(homeComp.score, 0);
    const startUtc = ev.date ?? new Date().toISOString();

    out.push({
      game_id: `espn_${ev.id}`,
      espn_event_id: String(ev.id),
      season_stage: (ev.season?.slug ?? "REGULAR").toUpperCase().slice(0, 15),
      game_date: toEasternDateString(startUtc),
      start_time_utc: startUtc,
      arena_name: comp.venue?.fullName ?? null,
      status,
      period,
      game_clock: gameClock,
      shot_clock: 24,
      is_clutch: computeIsClutch(status, period, gameClock, awayScore, homeScore),
      away_team_id: awayId,
      home_team_id: homeId,
      away_score: awayScore,
      home_score: homeScore,
      linescore: {
        away: (awayComp.linescores ?? []).map((ls) => parseIntSafe(ls.value, 0)),
        home: (homeComp.linescores ?? []).map((ls) => parseIntSafe(ls.value, 0)),
      },
    });
  }
  return out;
}

export function parseNbaScoreboardResponse(payload: NbaCdnScoreboardResponse): UpsertGameInput[] {
  const rawGames = payload.scoreboard?.games ?? [];
  const gameDate = payload.scoreboard?.gameDate ?? new Date().toISOString().slice(0, 10);
  const inputs: UpsertGameInput[] = [];

  for (const g of rawGames) {
    const awayId = normalizeTeamCode(g.awayTeam?.teamTricode);
    const homeId = normalizeTeamCode(g.homeTeam?.teamTricode);
    if (!awayId || !homeId) continue;

    const statusText = (g.gameStatusText ?? "").toUpperCase();
    const status: GameStatus =
      g.gameStatus === 3
        ? "FINAL"
        : g.gameStatus === 2
          ? statusText.includes("HALF")
            ? "HALFTIME"
            : "LIVE"
          : "SCHEDULED";
    const period = parseIntSafe(g.period, 0);
    const clock =
      status === "SCHEDULED"
        ? "12:00"
        : status === "FINAL"
          ? "0:00"
          : normalizeNbaClock(g.gameClock);
    const awayScore = parseIntSafe(g.awayTeam?.score, 0);
    const homeScore = parseIntSafe(g.homeTeam?.score, 0);

    inputs.push({
      game_id: g.gameId,
      season_stage: "REGULAR",
      game_date: gameDate,
      start_time_utc: g.gameTimeUTC ?? new Date().toISOString(),
      arena_name: g.arena?.arenaName ?? null,
      status,
      period,
      game_clock: clock,
      shot_clock: 24,
      is_clutch: computeIsClutch(status, period, clock, awayScore, homeScore),
      away_team_id: awayId,
      home_team_id: homeId,
      away_score: awayScore,
      home_score: homeScore,
      linescore: {
        away: (g.awayTeam?.periods ?? []).map((p) => parseIntSafe(p.score, 0)),
        home: (g.homeTeam?.periods ?? []).map((p) => parseIntSafe(p.score, 0)),
      },
    });
  }
  return inputs;
}

function isGameUnchanged(existing: Game | undefined, incoming: UpsertGameInput): boolean {
  if (!existing) return false;
  if (
    existing.status !== incoming.status ||
    existing.period !== incoming.period ||
    existing.game_clock !== incoming.game_clock ||
    existing.away_score !== incoming.away_score ||
    existing.home_score !== incoming.home_score ||
    existing.is_clutch !== incoming.is_clutch ||
    existing.game_date !== incoming.game_date ||
    existing.start_time_utc !== incoming.start_time_utc ||
    existing.away_team_id !== incoming.away_team_id ||
    existing.home_team_id !== incoming.home_team_id
  ) {
    return false;
  }
  if (incoming.espn_event_id && existing.espn_event_id !== incoming.espn_event_id) return false;
  if (incoming.arena_name && existing.arena_name !== incoming.arena_name) return false;
  const exAway = existing.linescore?.away ?? [];
  const exHome = existing.linescore?.home ?? [];
  const inAway = incoming.linescore?.away ?? [];
  const inHome = incoming.linescore?.home ?? [];
  if (exAway.length !== inAway.length || exHome.length !== inHome.length) return false;
  for (let i = 0; i < inAway.length; i++) {
    if (exAway[i] !== inAway[i]) return false;
  }
  for (let i = 0; i < inHome.length; i++) {
    if (exHome[i] !== inHome[i]) return false;
  }
  return true;
}

export async function ingestScoreboard(
  repo: CourtWireRepository = getRepo(),
  options?: { existingGames?: Game[] },
): Promise<{
  games: Game[];
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
}> {
  const result = await executeWithCircuitBreaker<UpsertGameInput[]>({
    workerName: "scoreboard",
    repo,
    primary: async () => {
      const payload = await fetchJsonWithHeaders<NbaCdnScoreboardResponse>(
        "https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json",
      );
      return parseNbaScoreboardResponse(payload);
    },
    fallback: async () => {
      const todayPayload = await fetchJsonWithHeaders<EspnScoreboardResponse>(
        "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard",
      );
      return parseEspnEvents(todayPayload);
    },
    validate: (games) => Array.isArray(games) && games.length > 0,
  });

  const combined: UpsertGameInput[] = [...result.data];
  const hasCompletedOrLive = combined.some(
    (g) => g.status === "LIVE" || g.status === "HALFTIME" || g.status === "FINAL",
  );
  if (!hasCompletedOrLive) {
    for (const offset of [-1, -2]) {
      try {
        const yPayload = await fetchJsonWithHeaders<EspnScoreboardResponse>(
          `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${shiftDateYmd(offset)}`,
        );
        const pastGames = parseEspnEvents(yPayload);
        for (const pg of pastGames) {
          const duplicateMatchup = combined.some(
            (c) =>
              c.game_id === pg.game_id ||
              (c.game_date === pg.game_date &&
                c.away_team_id === pg.away_team_id &&
                c.home_team_id === pg.home_team_id),
          );
          if (!duplicateMatchup) {
            combined.push(pg);
          }
        }
        if (pastGames.some((g) => g.status === "FINAL")) break;
      } catch {
        // Continue checking previous day
      }
    }
  }

  const existingById = new Map<string, Game>();
  for (const eg of options?.existingGames ?? []) {
    existingById.set(eg.game_id, eg);
  }

  const saved: Game[] = [];
  for (const g of combined) {
    const existing = existingById.get(g.game_id);
    if (existing && isGameUnchanged(existing, g)) {
      saved.push(existing);
    } else {
      saved.push(await repo.upsertGame(g));
    }
  }

  return {
    games: saved,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}
