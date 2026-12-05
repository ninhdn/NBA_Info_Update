-- Live NBA Fantasy Weekly Round Schedule & Per-Game Player Logs

CREATE TABLE IF NOT EXISTS fantasy_round_games (
  round_number INT NOT NULL,
  game_id VARCHAR(25) NOT NULL,
  espn_event_id VARCHAR(25) NOT NULL,
  game_date DATE NOT NULL,
  start_time_utc TIMESTAMPTZ NOT NULL,
  status VARCHAR(15) NOT NULL CHECK (status IN ('SCHEDULED', 'LIVE', 'HALFTIME', 'FINAL', 'POSTPONED')),
  away_team_id VARCHAR(10) NOT NULL,
  home_team_id VARCHAR(10) NOT NULL,
  away_score INT DEFAULT 0,
  home_score INT DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (round_number, game_id)
);

CREATE TABLE IF NOT EXISTS fantasy_round_logs (
  round_number INT NOT NULL,
  game_id VARCHAR(25) NOT NULL,
  game_date DATE NOT NULL,
  player_key VARCHAR(80) NOT NULL,
  player_id UUID,
  player_name TEXT NOT NULL,
  team_id VARCHAR(10) NOT NULL,
  opponent_id VARCHAR(10) NOT NULL,
  position VARCHAR(8),
  is_starter BOOLEAN DEFAULT FALSE,
  minutes VARCHAR(10) DEFAULT '00:00',
  pts INT DEFAULT 0,
  reb INT DEFAULT 0,
  ast INT DEFAULT 0,
  stl INT DEFAULT 0,
  blk INT DEFAULT 0,
  tov INT DEFAULT 0,
  fgm INT DEFAULT 0,
  fga INT DEFAULT 0,
  fg3m INT DEFAULT 0,
  fg3a INT DEFAULT 0,
  ftm INT DEFAULT 0,
  fta INT DEFAULT 0,
  plus_minus INT DEFAULT 0,
  dd INT DEFAULT 0,
  td INT DEFAULT 0,
  fpts_yahoo NUMERIC(6,1) DEFAULT 0,
  fpts_espn NUMERIC(6,1) DEFAULT 0,
  fpts_sleeper NUMERIC(6,1) DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (round_number, game_id, player_key)
);

CREATE INDEX IF NOT EXISTS idx_fantasy_games_round_date ON fantasy_round_games(round_number, game_date);
CREATE INDEX IF NOT EXISTS idx_fantasy_logs_round_team ON fantasy_round_logs(round_number, team_id);
