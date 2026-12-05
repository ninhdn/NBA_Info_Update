-- Season-Long NBA Fantasy Player Averages & Totals

CREATE TABLE IF NOT EXISTS fantasy_season_stats (
  season VARCHAR(12) NOT NULL,
  player_key VARCHAR(80) NOT NULL,
  player_id UUID,
  espn_player_id INT,
  player_name TEXT NOT NULL,
  team_id VARCHAR(10) NOT NULL,
  position VARCHAR(12),
  gp INT DEFAULT 0,
  total_min NUMERIC(7,1) DEFAULT 0,
  avg_min NUMERIC(5,1) DEFAULT 0,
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
  dd INT DEFAULT 0,
  td INT DEFAULT 0,
  fpts_yahoo NUMERIC(8,1) DEFAULT 0,
  fpts_espn NUMERIC(8,1) DEFAULT 0,
  fpts_sleeper NUMERIC(8,1) DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (season, player_key)
);

CREATE INDEX IF NOT EXISTS idx_fantasy_season_team ON fantasy_season_stats(season, team_id);
