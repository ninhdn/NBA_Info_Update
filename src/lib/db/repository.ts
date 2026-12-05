import type {
  BoxScoreRow,
  Conference,
  DbStats,
  FantasyGameLog,
  FantasyRoundGame,
  FantasySeasonStatRow,
  Game,
  GameWithTeams,
  InjuryReport,
  InjuryStatus,
  PipelineHealth,
  Player,
  ProviderMode,
  Team,
  WireCategory,
  WireItem,
} from "@/lib/types";

export interface UpsertTeamInput {
  id: string;
  wins?: number;
  losses?: number;
  win_pct?: number;
  games_back?: number;
  ortg?: number;
  drtg?: number;
  last_10?: string;
  streak?: string;
}

export interface UpsertPlayerInput {
  nba_player_id?: number | null;
  espn_player_id?: number | null;
  team_id?: string | null;
  full_name: string;
  jersey_number?: string | null;
  position?: string | null;
  is_two_way?: boolean;
  contract_summary?: Player["contract_summary"];
  season_averages?: Player["season_averages"];
}

export interface PlayerTelemetryPatch {
  player_id: string;
  espn_player_id?: number | null;
  team_id?: string | null;
  jersey_number?: string | null;
  position?: string | null;
  is_two_way?: boolean;
  contract_summary?: Player["contract_summary"];
  season_averages?: Player["season_averages"];
}

export interface UpsertGameInput {
  game_id: string;
  espn_event_id?: string | null;
  season_stage?: string;
  game_date: string;
  start_time_utc: string;
  arena_name?: string | null;
  status: Game["status"];
  period: number;
  game_clock: string;
  shot_clock?: number;
  is_clutch: boolean;
  away_team_id: string;
  home_team_id: string;
  away_score: number;
  home_score: number;
  linescore: Game["linescore"];
  lead_changes?: number;
  max_lead?: number;
  lead_sparkline?: Game["lead_sparkline"];
  latest_play?: string | null;
}

export interface UpsertBoxScoreInput {
  game_id: string;
  player_id: string;
  team_id: string;
  is_starter: boolean;
  on_court: boolean;
  dnp_reason: string | null;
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
  plus_minus: number;
  ts_pct: number;
}

export interface UpsertInjuryInput {
  player_id: string;
  team_id: string;
  report_date: string;
  status: InjuryStatus;
  injury_detail: string;
  source_name: string;
  source_url?: string | null;
}

export interface InsertWireItemInput {
  semantic_hash: string;
  category: WireCategory;
  priority_badge: string;
  headline_vi: string;
  summary_vi: string;
  related_teams: string[];
  related_players?: string[];
  primary_source: string;
  source_url?: string | null;
  corroborating_sources?: string[];
  corroborating_count?: number;
  published_at?: string;
}

export interface UpsertPipelineHealthInput {
  worker_name: string;
  active_provider: ProviderMode;
  consecutive_failures: number;
  last_latency_ms: number;
  fallback_until: string | null;
  last_success_at: string | null;
  last_error: string | null;
}

export interface CourtWireRepository {
  readonly adapterName: "sqlite" | "supabase" | "d1";

  // Teams & Standings
  upsertTeams(teams: UpsertTeamInput[]): Promise<void>;
  getTeams(): Promise<Team[]>;
  getTeamById(id: string): Promise<Team | null>;
  getStandings(conference?: Conference): Promise<{ east: Team[]; west: Team[] }>;

  // Players
  upsertPlayer(player: UpsertPlayerInput): Promise<Player>;
  bulkUpdatePlayerTelemetry(patches: PlayerTelemetryPatch[]): Promise<number>;
  getPlayerById(id: string): Promise<Player | null>;
  getPlayerByEspnId(espnPlayerId: number): Promise<Player | null>;
  findPlayerByName(fullName: string, teamId?: string | null): Promise<Player | null>;
  searchPlayers(query: string, limit?: number): Promise<Player[]>;
  getAllPlayers(): Promise<Player[]>;

  // Games
  upsertGame(game: UpsertGameInput): Promise<Game>;
  getGames(limit?: number): Promise<GameWithTeams[]>;
  getGameById(gameId: string): Promise<GameWithTeams | null>;

  // Box Scores
  upsertBoxScores(rows: UpsertBoxScoreInput[]): Promise<void>;
  getBoxScoresForGame(gameId: string): Promise<BoxScoreRow[]>;
  getRecentBoxScoreForPlayer(playerId: string): Promise<BoxScoreRow | null>;

  // Injuries
  upsertInjuryReports(reports: UpsertInjuryInput[]): Promise<void>;
  getInjuries(filters?: {
    teamId?: string;
    status?: InjuryStatus | "ALL";
    source?: string;
    query?: string;
    limit?: number;
  }): Promise<InjuryReport[]>;
  getInjuriesForMatchup(awayTeamId: string, homeTeamId: string): Promise<InjuryReport[]>;
  getInjuriesForPlayer(playerId: string): Promise<InjuryReport[]>;

  // Wire Items
  findWireItemByHashWithinHours(semanticHash: string, hours: number): Promise<WireItem | null>;
  insertWireItem(item: InsertWireItemInput): Promise<WireItem>;
  incrementWireCorroboration(
    id: string,
    source: string,
    sourceUrl?: string | null,
  ): Promise<{ item: WireItem; incremented: boolean }>;
  getWireItems(filters?: {
    category?: WireCategory | "ALL";
    query?: string;
    limit?: number;
  }): Promise<WireItem[]>;

  // Fantasy Rounds & Season Stats
  upsertFantasyRoundGames(games: Omit<FantasyRoundGame, "updated_at">[]): Promise<void>;
  getFantasyRoundGames(roundNumber: number): Promise<FantasyRoundGame[]>;
  upsertFantasyRoundLogs(logs: Omit<FantasyGameLog, "updated_at">[]): Promise<void>;
  getFantasyRoundLogs(roundNumber: number): Promise<FantasyGameLog[]>;
  getCachedFantasyFinalGameIds(roundNumber: number): Promise<string[]>;
  upsertFantasySeasonStats(rows: Omit<FantasySeasonStatRow, "updated_at">[]): Promise<void>;
  getFantasySeasonStats(season: string): Promise<FantasySeasonStatRow[]>;

  // Pipeline Health
  upsertPipelineHealth(input: UpsertPipelineHealthInput): Promise<PipelineHealth>;
  getPipelineHealth(workerName: string): Promise<PipelineHealth | null>;
  getAllPipelineHealth(): Promise<PipelineHealth[]>;

  // Sync State
  getSyncState<T>(key: string): Promise<T | null>;
  setSyncState<T>(key: string, value: T): Promise<void>;

  // Diagnostics
  getDbStats(): Promise<DbStats>;
}
