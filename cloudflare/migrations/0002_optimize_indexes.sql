-- Performance indexes to eliminate full-table scans on D1 Free tier

CREATE INDEX IF NOT EXISTS idx_players_lower_name_team ON players(LOWER(full_name), team_id);
CREATE INDEX IF NOT EXISTS idx_players_lower_name ON players(LOWER(full_name));
CREATE INDEX IF NOT EXISTS idx_fantasy_logs_round_game ON fantasy_round_logs(round_number, game_id);
CREATE INDEX IF NOT EXISTS idx_injuries_player ON injury_reports(player_id);
