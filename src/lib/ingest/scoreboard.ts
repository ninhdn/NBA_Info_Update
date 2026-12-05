import { normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository, UpsertGameInput } from "@/lib/db/repository";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import { computeIsClutch, normalizeNbaClock, parseIntSafe } from "@/lib/ingest/stats";
import type { Game, GameStatus } from "@/lib/types";

interface NbaCdnScoreboardResponse {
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

interface EspnScoreboardResponse {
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

function toEasternDateString(isoUtc: string): string {
  try {
    const dt = new Date(isoUtc);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(dt);
    return parts; // YYYY-MM-DD
  } catch {
    return isoUtc.slice(0, 10);
  }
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

function parseEspnEvents(payload: EspnScoreboardResponse): UpsertGameInput[] {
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

export async function ingestScoreboard(repo: CourtWireRepository = getRepo()): Promise<{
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

  const saved: Game[] = [];
  for (const g of combined) {
    saved.push(await repo.upsertGame(g));
  }

  return {
    games: saved,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}
