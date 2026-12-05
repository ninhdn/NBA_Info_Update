export type Conference = "EAST" | "WEST";

export type GameStatus = "SCHEDULED" | "LIVE" | "HALFTIME" | "FINAL" | "POSTPONED";

export type InjuryStatus = "OUT" | "DOUBTFUL" | "QUESTIONABLE" | "PROBABLE" | "AVAILABLE";

export type WireCategory = "TRADE" | "SIGNING" | "WAIVER" | "INJURY" | "SIDELINE";

export type ProviderMode = "PRIMARY" | "FALLBACK";

export type ScheduleMode = "IDLE_WINDOW" | "PREGAME_WARMUP" | "LIVE_WINDOW" | "COOLDOWN_FINAL";

export type TransferWindowKind = "OFFSEASON_FA" | "TRADE_DEADLINE" | "CLOSED";

export interface TransferWindowStatus {
  isOpen: boolean;
  window: TransferWindowKind;
  label: string;
  nextWindowStart: string;
}

export interface PlayerTelemetrySyncState {
  finalizedGameIds: string[];
  lastSeasonAvgSyncAt: string | null;
  lastSeasonAvgTriggerGameId: string | null;
  lastContractSyncAt: string | null;
  lastContractSyncWindow: TransferWindowKind | null;
  lastContractSyncCount: number;
  contractSyncCursor?: number;
}

export interface TelemetryPolicySnapshot {
  contracts: {
    mode: "TRANSFER_WINDOW_ONLY";
    window: TransferWindowKind;
    isOpen: boolean;
    label: string;
    nextWindowStart: string;
    lastSyncAt: string | null;
    lastSyncWindow: TransferWindowKind | null;
    syncedCount: number;
  };
  seasonAverages: {
    mode: "POST_GAME_FINAL_ONLY";
    finalizedGamesTracked: number;
    lastSyncAt: string | null;
    lastTriggerGameId: string | null;
  };
}

export interface Team {
  id: string;
  nba_team_id: number;
  espn_team_id: number;
  full_name: string;
  city: string;
  conference: Conference;
  division: string;
  primary_color: string;
  secondary_color: string;
  wins: number;
  losses: number;
  win_pct: number;
  games_back: number;
  ortg: number;
  drtg: number;
  net_rtg: number;
  last_10: string;
  streak: string;
  updated_at: string;
}

export interface ContractSummary {
  salary_current?: string;
  salary_numeric?: number;
  years_remaining?: number;
  contract_type?: string;
  cap_hit_pct?: number;
  apron_note?: string;
  free_agency_year?: number;
  source?: string;
  synced_at?: string;
  sync_window?: TransferWindowKind;
}

export interface SeasonAverages {
  season?: string;
  gp?: number;
  min?: string;
  pts?: number;
  reb?: number;
  ast?: number;
  stl?: number;
  blk?: number;
  fg_pct?: number;
  fg3_pct?: number;
  ft_pct?: number;
  ts_pct?: number;
  synced_at?: string;
  synced_after_game_id?: string;
}

export interface Player {
  id: string;
  nba_player_id: number | null;
  espn_player_id: number | null;
  team_id: string | null;
  full_name: string;
  jersey_number: string | null;
  position: string | null;
  is_two_way: boolean;
  contract_summary: ContractSummary;
  season_averages: SeasonAverages;
  updated_at: string;
}

export interface LinescoreData {
  away: number[];
  home: number[];
}

export interface LeadSparklinePoint {
  period: number;
  clock: string;
  diff: number; // homeScore - awayScore
  homeScore: number;
  awayScore: number;
}

export interface PlayEvent {
  id?: string;
  period: number;
  clock: string;
  text: string;
  awayScore: number;
  homeScore: number;
  scoringPlay?: boolean;
  teamId?: string | null;
}

export interface Game {
  game_id: string;
  espn_event_id: string | null;
  season_stage: string;
  game_date: string;
  start_time_utc: string;
  arena_name: string | null;
  status: GameStatus;
  period: number;
  game_clock: string;
  shot_clock: number;
  is_clutch: boolean;
  away_team_id: string;
  home_team_id: string;
  away_score: number;
  home_score: number;
  linescore: LinescoreData;
  lead_changes: number;
  max_lead: number;
  lead_sparkline: LeadSparklinePoint[];
  latest_play: string | null;
  updated_at: string;
}

export interface GameWithTeams extends Game {
  away_team: Team;
  home_team: Team;
}

export interface BoxScoreRow {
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
  updated_at: string;
  // Joined player fields when queried for display
  player_name?: string;
  jersey_number?: string | null;
  position?: string | null;
  is_two_way?: boolean;
  espn_player_id?: number | null;
}

export interface InjuryReport {
  id: string;
  player_id: string;
  team_id: string;
  report_date: string;
  status: InjuryStatus;
  injury_detail: string;
  source_name: string;
  source_url: string | null;
  reported_at: string;
  // Joined player/team fields
  player_name?: string;
  jersey_number?: string | null;
  position?: string | null;
  team_full_name?: string;
  team_color?: string;
}

export interface WireItem {
  id: string;
  semantic_hash: string;
  category: WireCategory;
  priority_badge: string;
  headline_vi: string;
  summary_vi: string;
  related_teams: string[];
  related_players: string[];
  primary_source: string;
  source_url: string | null;
  corroborating_sources: string[];
  corroborating_count: number;
  published_at: string;
}

export interface PipelineHealth {
  worker_name: string;
  active_provider: ProviderMode;
  consecutive_failures: number;
  last_latency_ms: number;
  fallback_until: string | null;
  last_success_at: string | null;
  last_error: string | null;
}

export interface DbStats {
  teams: number;
  players: number;
  games: number;
  box_scores: number;
  injury_reports: number;
  wire_items: number;
  pipeline_health: number;
}

export interface SchedulerStatus {
  mode: ScheduleMode;
  liveGameCount: number;
  firstTipoffUtc: string | null;
  scoreboardIntervalMs: number;
  wireIntervalMs: number;
  injuriesIntervalMs: number;
  lastTickAt: string | null;
  running: boolean;
}

export type LiveStreamEvent =
  | {
      type: "heartbeat";
      timestamp: string;
      latencyMs: number;
      schedulerMode: ScheduleMode;
      activeProvider: ProviderMode;
      replayActive: boolean;
    }
  | {
      type: "game_update";
      game: GameWithTeams;
      plays?: PlayEvent[];
      source: "live" | "replay";
    }
  | {
      type: "boxscore_update";
      gameId: string;
      rows: BoxScoreRow[];
      source: "live" | "replay";
    }
  | {
      type: "wire_item";
      item: WireItem;
      isCorroborationUpdate?: boolean;
      source: "live" | "replay";
    }
  | {
      type: "health_update";
      workers: PipelineHealth[];
      scheduler: SchedulerStatus;
    };

export type FantasyFormat = "yahoo" | "espn" | "sleeper" | "nine_cat";

export interface FantasyRoundInfo {
  round_number: number;
  label: string;
  start_date: string;
  end_date: string;
  dates: string[];
  status: "FINAL" | "LIVE" | "UPCOMING";
}

export interface FantasyRoundGame {
  round_number: number;
  game_id: string;
  espn_event_id: string;
  game_date: string;
  start_time_utc: string;
  status: GameStatus;
  away_team_id: string;
  home_team_id: string;
  away_score: number;
  home_score: number;
  updated_at: string;
}

export interface FantasyGameLog {
  round_number: number;
  game_id: string;
  game_date: string;
  player_key: string;
  player_id: string | null;
  player_name: string;
  team_id: string;
  opponent_id: string;
  position: string | null;
  is_starter: boolean;
  minutes: string;
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  plus_minus: number;
  dd: number;
  td: number;
  fpts_yahoo: number;
  fpts_espn: number;
  fpts_sleeper: number;
  updated_at: string;
}

export interface FantasyTeamScheduleRow {
  team_id: string;
  team_name: string;
  team_color: string;
  played: number;
  live: number;
  remaining: number;
  total: number;
  has_b2b: boolean;
  games: Array<{
    game_id: string;
    game_date: string;
    opponent_id: string;
    home_away: "HOME" | "AWAY";
    status: GameStatus;
  }>;
}

export interface FantasyPlayerRoundSummary {
  player_key: string;
  player_id: string | null;
  player_name: string;
  team_id: string;
  team_color: string;
  position: string;
  gp: number;
  team_games_total: number;
  team_games_remaining: number;
  total_min: number;
  avg_min: number;
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  fg_pct: number;
  ft_pct: number;
  dd: number;
  td: number;
  fpts_yahoo: number;
  fpts_espn: number;
  fpts_sleeper: number;
  fpg_yahoo: number;
  fpg_espn: number;
  fpg_sleeper: number;
  fpm_yahoo: number;
  fpm_espn: number;
  fpm_sleeper: number;
  nine_cat_value: number;
  cat_z: {
    pts: number;
    reb: number;
    ast: number;
    stl: number;
    blk: number;
    fg3m: number;
    fg_pct: number;
    ft_pct: number;
    tov: number;
  };
  injury_status: InjuryStatus | null;
  injury_detail: string | null;
  is_live_game: boolean;
  game_logs: Array<{
    game_id: string;
    game_date: string;
    opponent_id: string;
    minutes: string;
    pts: number;
    reb: number;
    ast: number;
    stl: number;
    blk: number;
    tov: number;
    fg3m: number;
    fgm: number;
    fga: number;
    ftm: number;
    fta: number;
    fpts_yahoo: number;
    fpts_espn: number;
    fpts_sleeper: number;
  }>;
}

export interface FantasyRoundPayload {
  round: FantasyRoundInfo;
  generated_at: string;
  total_games: number;
  completed_games: number;
  live_games: number;
  remaining_games: number;
  active_provider: ProviderMode;
  latency_ms: number;
  team_schedule: FantasyTeamScheduleRow[];
  players: FantasyPlayerRoundSummary[];
}

export type FantasyScope = "round" | "season";

export interface FantasySeasonStatRow {
  season: string;
  player_key: string;
  player_id: string | null;
  espn_player_id: number | null;
  player_name: string;
  team_id: string;
  position: string | null;
  gp: number;
  total_min: number;
  avg_min: number;
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  dd: number;
  td: number;
  fpts_yahoo: number;
  fpts_espn: number;
  fpts_sleeper: number;
  updated_at: string;
}

export interface FantasySeasonPlayerSummary {
  player_key: string;
  player_id: string | null;
  player_name: string;
  team_id: string;
  team_color: string;
  position: string;
  gp: number;
  avg_min: number;
  total_min: number;
  ppg: number;
  rpg: number;
  apg: number;
  spg: number;
  bpg: number;
  tpg: number;
  fg3pg: number;
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  fg_pct: number;
  ft_pct: number;
  dd: number;
  td: number;
  fpts_yahoo: number;
  fpts_espn: number;
  fpts_sleeper: number;
  fpg_yahoo: number;
  fpg_espn: number;
  fpg_sleeper: number;
  fpm_yahoo: number;
  fpm_espn: number;
  fpm_sleeper: number;
  nine_cat_value: number;
  cat_z: {
    pts: number;
    reb: number;
    ast: number;
    stl: number;
    blk: number;
    fg3m: number;
    fg_pct: number;
    ft_pct: number;
    tov: number;
  };
  injury_status: InjuryStatus | null;
  injury_detail: string | null;
}

export interface FantasySeasonPayload {
  season: string;
  generated_at: string;
  total_players: number;
  active_healthy_count: number;
  out_count: number;
  active_provider: ProviderMode;
  latency_ms: number;
  players: FantasySeasonPlayerSummary[];
}
