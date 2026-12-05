import type { Conference } from "@/lib/types";

export interface NbaTeamSeed {
  id: string;
  nba_team_id: number;
  espn_team_id: number;
  full_name: string;
  city: string;
  conference: Conference;
  division: string;
  primary_color: string;
  secondary_color: string;
}

export const NBA_TEAMS: NbaTeamSeed[] = [
  { id: "ATL", nba_team_id: 1610612737, espn_team_id: 1, full_name: "Atlanta Hawks", city: "Atlanta", conference: "EAST", division: "Southeast", primary_color: "#E03A3E", secondary_color: "#C1D32F" },
  { id: "BKN", nba_team_id: 1610612751, espn_team_id: 17, full_name: "Brooklyn Nets", city: "Brooklyn", conference: "EAST", division: "Atlantic", primary_color: "#4B5563", secondary_color: "#FFFFFF" },
  { id: "BOS", nba_team_id: 1610612738, espn_team_id: 2, full_name: "Boston Celtics", city: "Boston", conference: "EAST", division: "Atlantic", primary_color: "#007A33", secondary_color: "#BA9653" },
  { id: "CHA", nba_team_id: 1610612766, espn_team_id: 30, full_name: "Charlotte Hornets", city: "Charlotte", conference: "EAST", division: "Southeast", primary_color: "#00788C", secondary_color: "#A1A1A4" },
  { id: "CHI", nba_team_id: 1610612741, espn_team_id: 4, full_name: "Chicago Bulls", city: "Chicago", conference: "EAST", division: "Central", primary_color: "#CE1141", secondary_color: "#111111" },
  { id: "CLE", nba_team_id: 1610612739, espn_team_id: 5, full_name: "Cleveland Cavaliers", city: "Cleveland", conference: "EAST", division: "Central", primary_color: "#860038", secondary_color: "#FDBB30" },
  { id: "DAL", nba_team_id: 1610612742, espn_team_id: 6, full_name: "Dallas Mavericks", city: "Dallas", conference: "WEST", division: "Southwest", primary_color: "#00538C", secondary_color: "#B8C4CA" },
  { id: "DEN", nba_team_id: 1610612743, espn_team_id: 7, full_name: "Denver Nuggets", city: "Denver", conference: "WEST", division: "Northwest", primary_color: "#0E2240", secondary_color: "#FEC524" },
  { id: "DET", nba_team_id: 1610612765, espn_team_id: 8, full_name: "Detroit Pistons", city: "Detroit", conference: "EAST", division: "Central", primary_color: "#C8102E", secondary_color: "#1D42BA" },
  { id: "GSW", nba_team_id: 1610612744, espn_team_id: 9, full_name: "Golden State Warriors", city: "Golden State", conference: "WEST", division: "Pacific", primary_color: "#1D428A", secondary_color: "#FFC72C" },
  { id: "HOU", nba_team_id: 1610612745, espn_team_id: 10, full_name: "Houston Rockets", city: "Houston", conference: "WEST", division: "Southwest", primary_color: "#CE1141", secondary_color: "#C4CED4" },
  { id: "IND", nba_team_id: 1610612754, espn_team_id: 11, full_name: "Indiana Pacers", city: "Indiana", conference: "EAST", division: "Central", primary_color: "#002D62", secondary_color: "#FDBB30" },
  { id: "LAC", nba_team_id: 1610612746, espn_team_id: 12, full_name: "LA Clippers", city: "Los Angeles", conference: "WEST", division: "Pacific", primary_color: "#C8102E", secondary_color: "#1D428A" },
  { id: "LAL", nba_team_id: 1610612747, espn_team_id: 13, full_name: "Los Angeles Lakers", city: "Los Angeles", conference: "WEST", division: "Pacific", primary_color: "#552583", secondary_color: "#FDB927" },
  { id: "MEM", nba_team_id: 1610612763, espn_team_id: 29, full_name: "Memphis Grizzlies", city: "Memphis", conference: "WEST", division: "Southwest", primary_color: "#5D76A9", secondary_color: "#12173F" },
  { id: "MIA", nba_team_id: 1610612748, espn_team_id: 14, full_name: "Miami Heat", city: "Miami", conference: "EAST", division: "Southeast", primary_color: "#98002E", secondary_color: "#F9A01B" },
  { id: "MIL", nba_team_id: 1610612749, espn_team_id: 15, full_name: "Milwaukee Bucks", city: "Milwaukee", conference: "EAST", division: "Central", primary_color: "#00471B", secondary_color: "#EEE1C6" },
  { id: "MIN", nba_team_id: 1610612750, espn_team_id: 16, full_name: "Minnesota Timberwolves", city: "Minnesota", conference: "WEST", division: "Northwest", primary_color: "#0C2340", secondary_color: "#78BE20" },
  { id: "NOP", nba_team_id: 1610612740, espn_team_id: 3, full_name: "New Orleans Pelicans", city: "New Orleans", conference: "WEST", division: "Southwest", primary_color: "#0C2340", secondary_color: "#C8102E" },
  { id: "NYK", nba_team_id: 1610612752, espn_team_id: 18, full_name: "New York Knicks", city: "New York", conference: "EAST", division: "Atlantic", primary_color: "#006BB6", secondary_color: "#F58426" },
  { id: "OKC", nba_team_id: 1610612760, espn_team_id: 25, full_name: "Oklahoma City Thunder", city: "Oklahoma City", conference: "WEST", division: "Northwest", primary_color: "#007AC1", secondary_color: "#EF3B24" },
  { id: "ORL", nba_team_id: 1610612753, espn_team_id: 19, full_name: "Orlando Magic", city: "Orlando", conference: "EAST", division: "Southeast", primary_color: "#0077C0", secondary_color: "#C4CED4" },
  { id: "PHI", nba_team_id: 1610612755, espn_team_id: 20, full_name: "Philadelphia 76ers", city: "Philadelphia", conference: "EAST", division: "Atlantic", primary_color: "#006BB6", secondary_color: "#ED174C" },
  { id: "PHX", nba_team_id: 1610612756, espn_team_id: 21, full_name: "Phoenix Suns", city: "Phoenix", conference: "WEST", division: "Pacific", primary_color: "#1D1160", secondary_color: "#E56020" },
  { id: "POR", nba_team_id: 1610612757, espn_team_id: 22, full_name: "Portland Trail Blazers", city: "Portland", conference: "WEST", division: "Northwest", primary_color: "#E03A3E", secondary_color: "#111111" },
  { id: "SAC", nba_team_id: 1610612758, espn_team_id: 23, full_name: "Sacramento Kings", city: "Sacramento", conference: "WEST", division: "Pacific", primary_color: "#5A2D81", secondary_color: "#63727A" },
  { id: "SAS", nba_team_id: 1610612759, espn_team_id: 24, full_name: "San Antonio Spurs", city: "San Antonio", conference: "WEST", division: "Southwest", primary_color: "#8A8D8F", secondary_color: "#000000" },
  { id: "TOR", nba_team_id: 1610612761, espn_team_id: 28, full_name: "Toronto Raptors", city: "Toronto", conference: "EAST", division: "Atlantic", primary_color: "#CE1141", secondary_color: "#A1A1A4" },
  { id: "UTA", nba_team_id: 1610612762, espn_team_id: 26, full_name: "Utah Jazz", city: "Utah", conference: "WEST", division: "Northwest", primary_color: "#002B5C", secondary_color: "#F9A01B" },
  { id: "WAS", nba_team_id: 1610612764, espn_team_id: 27, full_name: "Washington Wizards", city: "Washington", conference: "EAST", division: "Southeast", primary_color: "#002B5C", secondary_color: "#E31837" },
];

const CODE_ALIASES: Record<string, string> = {
  GS: "GSW",
  NO: "NOP",
  NOH: "NOP",
  NOK: "NOP",
  NY: "NYK",
  SA: "SAS",
  UTAH: "UTA",
  WSH: "WAS",
  PHO: "PHX",
  BRK: "BKN",
  NJN: "BKN",
  CHO: "CHA",
  CHH: "CHA",
  SEA: "OKC",
  VAN: "MEM",
};

const TEAM_BY_CODE = new Map(NBA_TEAMS.map((t) => [t.id, t]));
const TEAM_BY_NBA_ID = new Map(NBA_TEAMS.map((t) => [t.nba_team_id, t]));

export function getTeamByNbaId(nbaTeamId?: number | null): NbaTeamSeed | undefined {
  if (nbaTeamId == null || !Number.isFinite(nbaTeamId)) return undefined;
  return TEAM_BY_NBA_ID.get(nbaTeamId);
}

export function normalizeTeamCode(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (TEAM_BY_CODE.has(upper)) return upper;
  if (CODE_ALIASES[upper]) return CODE_ALIASES[upper];

  const lower = trimmed.toLowerCase();
  if (lower.includes("clippers")) return "LAC";
  if (lower.includes("lakers")) return "LAL";
  if (lower.includes("trail blazers") || lower.includes("blazers")) return "POR";
  if (lower.includes("76ers") || lower.includes("sixers")) return "PHI";

  for (const team of NBA_TEAMS) {
    if (lower === team.full_name.toLowerCase()) return team.id;
    const nickname = team.full_name.split(" ").pop()?.toLowerCase() ?? "";
    if (nickname && lower.includes(nickname)) return team.id;
    if (team.city !== "Los Angeles" && lower.includes(team.city.toLowerCase())) {
      return team.id;
    }
  }

  return null;
}
