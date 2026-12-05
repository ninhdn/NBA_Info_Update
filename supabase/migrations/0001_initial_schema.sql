-- COURT//WIRE — Initial Database Schema (PostgreSQL 16 / Supabase)

-- 1. Bảng Đội bóng (30 CLB NBA)
CREATE TABLE IF NOT EXISTS teams (
  id VARCHAR(10) PRIMARY KEY, -- Mã chuẩn 3 ký tự: 'BOS', 'DEN', 'LAL'...
  nba_team_id INT UNIQUE NOT NULL,
  espn_team_id INT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  city TEXT NOT NULL,
  conference VARCHAR(4) NOT NULL CHECK (conference IN ('EAST', 'WEST')),
  division TEXT NOT NULL,
  primary_color CHAR(7) NOT NULL,
  secondary_color CHAR(7) NOT NULL,
  wins INT DEFAULT 0,
  losses INT DEFAULT 0,
  win_pct NUMERIC(4,3) DEFAULT 0.000,
  games_back NUMERIC(4,1) DEFAULT 0.0,
  ortg NUMERIC(5,2) DEFAULT 0.00,
  drtg NUMERIC(5,2) DEFAULT 0.00,
  net_rtg NUMERIC(5,2) GENERATED ALWAYS AS (ortg - drtg) STORED,
  last_10 VARCHAR(6) DEFAULT '0-0',
  streak VARCHAR(6) DEFAULT '—',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Bảng Cầu thủ
CREATE TABLE IF NOT EXISTS players (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nba_player_id INT UNIQUE,
  espn_player_id INT UNIQUE,
  team_id VARCHAR(10) REFERENCES teams(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  jersey_number VARCHAR(4),
  position VARCHAR(5),
  is_two_way BOOLEAN DEFAULT FALSE,
  contract_summary JSONB DEFAULT '{}'::jsonb,
  season_averages JSONB DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Bảng Trận đấu
CREATE TABLE IF NOT EXISTS games (
  game_id VARCHAR(20) PRIMARY KEY,
  espn_event_id VARCHAR(20) UNIQUE,
  season_stage VARCHAR(15) DEFAULT 'REGULAR',
  game_date DATE NOT NULL,
  start_time_utc TIMESTAMPTZ NOT NULL,
  arena_name TEXT,
  status VARCHAR(15) NOT NULL CHECK (status IN ('SCHEDULED', 'LIVE', 'HALFTIME', 'FINAL', 'POSTPONED')),
  period INT DEFAULT 0,
  game_clock VARCHAR(10) DEFAULT '12:00',
  shot_clock INT DEFAULT 24,
  is_clutch BOOLEAN DEFAULT FALSE,
  away_team_id VARCHAR(10) REFERENCES teams(id),
  home_team_id VARCHAR(10) REFERENCES teams(id),
  away_score INT DEFAULT 0,
  home_score INT DEFAULT 0,
  linescore JSONB DEFAULT '{"away":[], "home":[]}'::jsonb,
  lead_changes INT DEFAULT 0,
  max_lead INT DEFAULT 0,
  lead_sparkline JSONB DEFAULT '[]'::jsonb,
  latest_play TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Bảng Box Score chi tiết từng cầu thủ trong trận
CREATE TABLE IF NOT EXISTS box_scores (
  game_id VARCHAR(20) REFERENCES games(game_id) ON DELETE CASCADE,
  player_id UUID REFERENCES players(id) ON DELETE CASCADE,
  team_id VARCHAR(10) REFERENCES teams(id),
  is_starter BOOLEAN DEFAULT FALSE,
  on_court BOOLEAN DEFAULT FALSE,
  dnp_reason TEXT,
  minutes VARCHAR(8) DEFAULT '00:00',
  pts INT DEFAULT 0,
  reb INT DEFAULT 0,
  ast INT DEFAULT 0,
  stl INT DEFAULT 0,
  blk INT DEFAULT 0,
  tov INT DEFAULT 0,
  pf INT DEFAULT 0,
  fgm INT DEFAULT 0,
  fga INT DEFAULT 0,
  fg3m INT DEFAULT 0,
  fg3a INT DEFAULT 0,
  ftm INT DEFAULT 0,
  fta INT DEFAULT 0,
  plus_minus INT DEFAULT 0,
  ts_pct NUMERIC(5,2) DEFAULT 0.00,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (game_id, player_id)
);

-- 5. Bảng Báo cáo Chấn thương
CREATE TABLE IF NOT EXISTS injury_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id UUID REFERENCES players(id) ON DELETE CASCADE,
  team_id VARCHAR(10) REFERENCES teams(id),
  report_date DATE NOT NULL,
  status VARCHAR(15) NOT NULL CHECK (status IN ('OUT', 'DOUBTFUL', 'QUESTIONABLE', 'PROBABLE', 'AVAILABLE')),
  injury_detail TEXT NOT NULL,
  source_name TEXT NOT NULL,
  reported_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (player_id, report_date, status, injury_detail)
);

-- 6. Bảng Tin nóng Chuyển nhượng & Bên lề (Wire Items)
CREATE TABLE IF NOT EXISTS wire_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  semantic_hash CHAR(64) UNIQUE NOT NULL,
  category VARCHAR(15) NOT NULL CHECK (category IN ('TRADE', 'SIGNING', 'WAIVER', 'INJURY', 'SIDELINE')),
  priority_badge VARCHAR(25) NOT NULL,
  headline_vi TEXT NOT NULL,
  summary_vi TEXT NOT NULL,
  related_teams TEXT[] DEFAULT '{}',
  related_players UUID[] DEFAULT '{}',
  primary_source TEXT NOT NULL,
  corroborating_sources TEXT[] DEFAULT '{}',
  corroborating_count INT DEFAULT 1,
  published_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Bảng Giám sát Sức khoẻ Luồng Dữ liệu (Self-Healing Watchdog)
CREATE TABLE IF NOT EXISTS pipeline_health (
  worker_name VARCHAR(50) PRIMARY KEY,
  active_provider VARCHAR(20) DEFAULT 'PRIMARY',
  consecutive_failures INT DEFAULT 0,
  last_latency_ms INT DEFAULT 0,
  fallback_until TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_games_date_status ON games(game_date, status);
CREATE INDEX IF NOT EXISTS idx_wire_published ON wire_items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_injuries_date ON injury_reports(report_date DESC);
