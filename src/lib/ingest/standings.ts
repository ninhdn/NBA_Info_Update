import { normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository, UpsertTeamInput } from "@/lib/db/repository";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import { parseFloatSafe, parseIntSafe } from "@/lib/ingest/stats";
import type { Team } from "@/lib/types";

interface EspnStandingsResponse {
  children?: Array<{
    name?: string;
    standings?: {
      entries?: Array<{
        team?: {
          id?: string;
          abbreviation?: string;
          displayName?: string;
        };
        stats?: Array<{
          name?: string;
          value?: number;
          displayValue?: string;
        }>;
      }>;
    };
  }>;
}

function getStat(
  stats: Array<{ name?: string; value?: number; displayValue?: string }> | undefined,
  name: string,
) {
  return stats?.find((s) => s.name === name);
}

export async function ingestStandings(repo: CourtWireRepository = getRepo()): Promise<{
  teamsUpdated: number;
  teams: Team[];
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
}> {
  const result = await executeWithCircuitBreaker<UpsertTeamInput[]>({
    workerName: "standings",
    repo,
    primary: async () => {
      const payload = await fetchJsonWithHeaders<EspnStandingsResponse>(
        "https://site.api.espn.com/apis/v2/sports/basketball/nba/standings",
      );
      const inputs: UpsertTeamInput[] = [];
      for (const conf of payload.children ?? []) {
        for (const entry of conf.standings?.entries ?? []) {
          const code =
            normalizeTeamCode(entry.team?.abbreviation) ??
            normalizeTeamCode(entry.team?.displayName);
          if (!code) continue;
          const stats = entry.stats ?? [];
          const wins = parseIntSafe(getStat(stats, "wins")?.value ?? getStat(stats, "wins")?.displayValue, 0);
          const losses = parseIntSafe(getStat(stats, "losses")?.value ?? getStat(stats, "losses")?.displayValue, 0);
          const winPct = Number(
            parseFloatSafe(
              getStat(stats, "winPercent")?.value ?? getStat(stats, "winPercent")?.displayValue,
              wins + losses > 0 ? wins / (wins + losses) : 0,
            ).toFixed(3),
          );
          const gamesBack = Number(
            parseFloatSafe(
              getStat(stats, "gamesBehind")?.value ?? getStat(stats, "gamesBehind")?.displayValue,
              0,
            ).toFixed(1),
          );
          const ortg = Number(
            parseFloatSafe(
              getStat(stats, "avgPointsFor")?.value ?? getStat(stats, "avgPointsFor")?.displayValue,
              0,
            ).toFixed(2),
          );
          const drtg = Number(
            parseFloatSafe(
              getStat(stats, "avgPointsAgainst")?.value ?? getStat(stats, "avgPointsAgainst")?.displayValue,
              0,
            ).toFixed(2),
          );
          const last10 = (getStat(stats, "Last Ten Games")?.displayValue ?? "0-0").slice(0, 6);
          const streak = (getStat(stats, "streak")?.displayValue ?? "—").slice(0, 6);

          inputs.push({
            id: code,
            wins,
            losses,
            win_pct: winPct,
            games_back: gamesBack,
            ortg,
            drtg,
            last_10: last10,
            streak,
          });
        }
      }
      return inputs;
    },
    fallback: async () => {
      // Fallback via ESPN scoreboard teams/standings mirror
      const payload = await fetchJsonWithHeaders<EspnStandingsResponse>(
        "https://site.web.api.espn.com/apis/v2/sports/basketball/nba/standings",
      );
      const inputs: UpsertTeamInput[] = [];
      for (const conf of payload.children ?? []) {
        for (const entry of conf.standings?.entries ?? []) {
          const code =
            normalizeTeamCode(entry.team?.abbreviation) ??
            normalizeTeamCode(entry.team?.displayName);
          if (!code) continue;
          const stats = entry.stats ?? [];
          const wins = parseIntSafe(getStat(stats, "wins")?.value, 0);
          const losses = parseIntSafe(getStat(stats, "losses")?.value, 0);
          const winPct = Number(parseFloatSafe(getStat(stats, "winPercent")?.value, 0).toFixed(3));
          const gamesBack = Number(parseFloatSafe(getStat(stats, "gamesBehind")?.value, 0).toFixed(1));
          const ortg = Number(parseFloatSafe(getStat(stats, "avgPointsFor")?.value, 0).toFixed(2));
          const drtg = Number(parseFloatSafe(getStat(stats, "avgPointsAgainst")?.value, 0).toFixed(2));
          inputs.push({
            id: code,
            wins,
            losses,
            win_pct: winPct,
            games_back: gamesBack,
            ortg,
            drtg,
            last_10: (getStat(stats, "Last Ten Games")?.displayValue ?? "0-0").slice(0, 6),
            streak: (getStat(stats, "streak")?.displayValue ?? "—").slice(0, 6),
          });
        }
      }
      return inputs;
    },
    validate: (rows) => Array.isArray(rows) && rows.length >= 20,
  });

  await repo.upsertTeams(result.data);
  const teams = await repo.getTeams();
  return {
    teamsUpdated: result.data.length,
    teams,
    provider: result.provider,
    latencyMs: result.latencyMs,
  };
}
