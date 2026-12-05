-- COURT//WIRE D1 Schema Migration
-- Compatible with SQLite / Cloudflare D1

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  nba_team_id INTEGER UNIQUE NOT NULL,
  espn_team_id INTEGER UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  city TEXT NOT NULL,
  conference TEXT NOT NULL CHECK (conference IN ('EAST', 'WEST')),
  division TEXT NOT NULL,
  primary_color TEXT NOT NULL,
  secondary_color TEXT NOT NULL,
  wins INTEGER DEFAULT 0,
  losses INTEGER DEFAULT 0,
  win_pct REAL DEFAULT 0.000,
  games_back REAL DEFAULT 0.0,
  ortg REAL DEFAULT 0.00,
  drtg REAL DEFAULT 0.00,
  net_rtg REAL GENERATED ALWAYS AS (ROUND(ortg - drtg, 2)) STORED,
  last_10 TEXT DEFAULT '0-0',
  streak TEXT DEFAULT '—',
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  nba_player_id INTEGER UNIQUE,
  espn_player_id INTEGER UNIQUE,
  team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  jersey_number TEXT,
  position TEXT,
  is_two_way INTEGER DEFAULT 0,
  contract_summary TEXT DEFAULT '{}',
  season_averages TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS games (
  game_id TEXT PRIMARY KEY,
  espn_event_id TEXT UNIQUE,
  season_stage TEXT DEFAULT 'REGULAR',
  game_date TEXT NOT NULL,
  start_time_utc TEXT NOT NULL,
  arena_name TEXT,
  status TEXT NOT NULL CHECK (status IN ('SCHEDULED', 'LIVE', 'HALFTIME', 'FINAL', 'POSTPONED')),
  period INTEGER DEFAULT 0,
  game_clock TEXT DEFAULT '12:00',
  shot_clock INTEGER DEFAULT 24,
  is_clutch INTEGER DEFAULT 0,
  away_team_id TEXT REFERENCES teams(id),
  home_team_id TEXT REFERENCES teams(id),
  away_score INTEGER DEFAULT 0,
  home_score INTEGER DEFAULT 0,
  linescore TEXT DEFAULT '{"away":[],"home":[]}',
  lead_changes INTEGER DEFAULT 0,
  max_lead INTEGER DEFAULT 0,
  lead_sparkline TEXT DEFAULT '[]',
  latest_play TEXT,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS box_scores (
  game_id TEXT REFERENCES games(game_id) ON DELETE CASCADE,
  player_id TEXT REFERENCES players(id) ON DELETE CASCADE,
  team_id TEXT REFERENCES teams(id),
  is_starter INTEGER DEFAULT 0,
  on_court INTEGER DEFAULT 0,
  dnp_reason TEXT,
  minutes TEXT DEFAULT '00:00',
  pts INTEGER DEFAULT 0,
  reb INTEGER DEFAULT 0,
  ast INTEGER DEFAULT 0,
  stl INTEGER DEFAULT 0,
  blk INTEGER DEFAULT 0,
  tov INTEGER DEFAULT 0,
  pf INTEGER DEFAULT 0,
  fgm INTEGER DEFAULT 0,
  fga INTEGER DEFAULT 0,
  fg3m INTEGER DEFAULT 0,
  fg3a INTEGER DEFAULT 0,
  ftm INTEGER DEFAULT 0,
  fta INTEGER DEFAULT 0,
  plus_minus INTEGER DEFAULT 0,
  ts_pct REAL DEFAULT 0.00,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (game_id, player_id)
);

CREATE TABLE IF NOT EXISTS injury_reports (
  id TEXT PRIMARY KEY,
  player_id TEXT REFERENCES players(id) ON DELETE CASCADE,
  team_id TEXT REFERENCES teams(id),
  report_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OUT', 'DOUBTFUL', 'QUESTIONABLE', 'PROBABLE', 'AVAILABLE')),
  injury_detail TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT,
  reported_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (player_id, report_date, status, injury_detail)
);

CREATE TABLE IF NOT EXISTS wire_items (
  id TEXT PRIMARY KEY,
  semantic_hash TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('TRADE', 'SIGNING', 'WAIVER', 'INJURY', 'SIDELINE')),
  priority_badge TEXT NOT NULL,
  headline_vi TEXT NOT NULL,
  summary_vi TEXT NOT NULL,
  related_teams TEXT DEFAULT '[]',
  related_players TEXT DEFAULT '[]',
  primary_source TEXT NOT NULL,
  source_url TEXT,
  corroborating_sources TEXT DEFAULT '[]',
  corroborating_count INTEGER DEFAULT 1,
  published_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS pipeline_health (
  worker_name TEXT PRIMARY KEY,
  active_provider TEXT DEFAULT 'PRIMARY',
  consecutive_failures INTEGER DEFAULT 0,
  last_latency_ms INTEGER DEFAULT 0,
  fallback_until TEXT,
  last_success_at TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS fantasy_round_games (
  round_number INTEGER NOT NULL,
  game_id TEXT NOT NULL,
  espn_event_id TEXT NOT NULL,
  game_date TEXT NOT NULL,
  start_time_utc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SCHEDULED', 'LIVE', 'HALFTIME', 'FINAL', 'POSTPONED')),
  away_team_id TEXT NOT NULL,
  home_team_id TEXT NOT NULL,
  away_score INTEGER DEFAULT 0,
  home_score INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (round_number, game_id)
);

CREATE TABLE IF NOT EXISTS fantasy_round_logs (
  round_number INTEGER NOT NULL,
  game_id TEXT NOT NULL,
  game_date TEXT NOT NULL,
  player_key TEXT NOT NULL,
  player_id TEXT,
  player_name TEXT NOT NULL,
  team_id TEXT NOT NULL,
  opponent_id TEXT NOT NULL,
  position TEXT,
  is_starter INTEGER DEFAULT 0,
  minutes TEXT DEFAULT '00:00',
  pts INTEGER DEFAULT 0,
  reb INTEGER DEFAULT 0,
  ast INTEGER DEFAULT 0,
  stl INTEGER DEFAULT 0,
  blk INTEGER DEFAULT 0,
  tov INTEGER DEFAULT 0,
  fgm INTEGER DEFAULT 0,
  fga INTEGER DEFAULT 0,
  fg3m INTEGER DEFAULT 0,
  fg3a INTEGER DEFAULT 0,
  ftm INTEGER DEFAULT 0,
  fta INTEGER DEFAULT 0,
  plus_minus INTEGER DEFAULT 0,
  dd INTEGER DEFAULT 0,
  td INTEGER DEFAULT 0,
  fpts_yahoo REAL DEFAULT 0,
  fpts_espn REAL DEFAULT 0,
  fpts_sleeper REAL DEFAULT 0,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (round_number, game_id, player_key)
);

CREATE TABLE IF NOT EXISTS fantasy_season_stats (
  season TEXT NOT NULL,
  player_key TEXT NOT NULL,
  player_id TEXT,
  espn_player_id INTEGER,
  player_name TEXT NOT NULL,
  team_id TEXT NOT NULL,
  position TEXT,
  gp INTEGER DEFAULT 0,
  total_min REAL DEFAULT 0,
  avg_min REAL DEFAULT 0,
  pts INTEGER DEFAULT 0,
  reb INTEGER DEFAULT 0,
  ast INTEGER DEFAULT 0,
  stl INTEGER DEFAULT 0,
  blk INTEGER DEFAULT 0,
  tov INTEGER DEFAULT 0,
  fgm INTEGER DEFAULT 0,
  fga INTEGER DEFAULT 0,
  fg3m INTEGER DEFAULT 0,
  fg3a INTEGER DEFAULT 0,
  ftm INTEGER DEFAULT 0,
  fta INTEGER DEFAULT 0,
  dd INTEGER DEFAULT 0,
  td INTEGER DEFAULT 0,
  fpts_yahoo REAL DEFAULT 0,
  fpts_espn REAL DEFAULT 0,
  fpts_sleeper REAL DEFAULT 0,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (season, player_key)
);

CREATE TABLE IF NOT EXISTS scheduler_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_games_date_status ON games(game_date, status);
CREATE INDEX IF NOT EXISTS idx_wire_published ON wire_items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_injuries_date ON injury_reports(report_date DESC);
CREATE INDEX IF NOT EXISTS idx_players_name ON players(full_name);
CREATE INDEX IF NOT EXISTS idx_fantasy_games_round_date ON fantasy_round_games(round_number, game_date);
CREATE INDEX IF NOT EXISTS idx_fantasy_logs_round_team ON fantasy_round_logs(round_number, team_id);
CREATE INDEX IF NOT EXISTS idx_fantasy_season_team ON fantasy_season_stats(season, team_id);
