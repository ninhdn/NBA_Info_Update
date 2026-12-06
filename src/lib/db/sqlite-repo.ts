import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NBA_TEAMS } from "@/lib/data/nba-teams";
import type {
  BoxScoreRow,
  Conference,
  DbStats,
  FantasyGameLog,
  FantasyRoundGame,
  FantasySeasonStatRow,
  Game,
  GameStatus,
  GameWithTeams,
  InjuryReport,
  InjuryStatus,
  PipelineHealth,
  Player,
  Team,
  WireCategory,
  WireItem,
} from "@/lib/types";
import type {
  CourtWireRepository,
  InsertWireItemInput,
  PlayerTelemetryPatch,
  UpsertBoxScoreInput,
  UpsertGameInput,
  UpsertInjuryInput,
  UpsertPipelineHealthInput,
  UpsertPlayerInput,
  UpsertTeamInput,
} from "./repository";

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface SqliteStatementLike {
  run: (...args: unknown[]) => unknown;
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown[];
}

interface SqliteDatabaseLike {
  exec: (sql: string) => void;
  pragma: (directive: string) => unknown[];
  prepare: (sql: string) => SqliteStatementLike;
  transaction: <TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ) => (...args: TArgs) => TResult;
  close: () => void;
}

interface RawNodeSqliteStatement {
  run: (...args: unknown[]) => unknown;
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown[];
}

interface RawNodeSqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => RawNodeSqliteStatement;
  close: () => void;
}

function normalizeSqlValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

function createNodeSqliteAdapter(dbPath: string): SqliteDatabaseLike {
  const getBuiltin = (process as unknown as {
    getBuiltinModule?: (id: string) => { DatabaseSync?: new (p: string) => RawNodeSqliteDatabase } | undefined;
  }).getBuiltinModule;
  const sqliteMod = getBuiltin?.("node:sqlite");
  if (!sqliteMod?.DatabaseSync) {
    throw new Error("Node.js built-in node:sqlite (Node >= 22.5) is required for local SqliteRepository");
  }
  const raw = new sqliteMod.DatabaseSync(dbPath);

  const adaptArgs = (paramNames: string[], args: unknown[]): unknown[] => {
    if (
      args.length === 1 &&
      typeof args[0] === "object" &&
      args[0] !== null &&
      !Array.isArray(args[0]) &&
      !(args[0] instanceof Uint8Array)
    ) {
      const obj = args[0] as Record<string, unknown>;
      const mapped: Record<string, unknown> = {};
      for (const name of paramNames) {
        mapped[`@${name}`] = normalizeSqlValue(obj[name]);
      }
      return [mapped];
    }
    return args.map(normalizeSqlValue);
  };

  return {
    exec(sql: string) {
      raw.exec(sql);
    },
    pragma(directive: string) {
      return raw.prepare(`PRAGMA ${directive}`).all();
    },
    prepare(sql: string): SqliteStatementLike {
      const paramNames = Array.from(
        new Set(Array.from(sql.matchAll(/@([a-zA-Z0-9_]+)/g), (m) => m[1])),
      );
      const stmt = raw.prepare(sql);
      return {
        run: (...args: unknown[]) => stmt.run(...adaptArgs(paramNames, args)),
        get: (...args: unknown[]) => stmt.get(...adaptArgs(paramNames, args)),
        all: (...args: unknown[]) => stmt.all(...adaptArgs(paramNames, args)),
      };
    },
    transaction<TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult) {
      return (...args: TArgs): TResult => {
        raw.exec("BEGIN");
        try {
          const result = fn(...args);
          raw.exec("COMMIT");
          return result;
        } catch (err) {
          try {
            raw.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors if transaction already aborted
          }
          throw err;
        }
      };
    },
    close() {
      raw.close();
    },
  };
}

export class SqliteRepository implements CourtWireRepository {
  public readonly adapterName = "sqlite" as const;
  private db: SqliteDatabaseLike;

  constructor(dbPath?: string) {
    const resolvedPath =
      dbPath ||
      process.env.COURTWIRE_DB_PATH ||
      path.join(process.cwd(), "data", "courtwire.db");
    if (resolvedPath !== ":memory:") {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    }
    this.db = createNodeSqliteAdapter(resolvedPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.initSchema();
    this.seedTeams();
  }

  private initSchema(): void {
    this.db.exec(`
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
      CREATE INDEX IF NOT EXISTS idx_players_lower_name_team ON players(LOWER(full_name), team_id);
      CREATE INDEX IF NOT EXISTS idx_players_lower_name ON players(LOWER(full_name));
      CREATE INDEX IF NOT EXISTS idx_fantasy_games_round_date ON fantasy_round_games(round_number, game_date);
      CREATE INDEX IF NOT EXISTS idx_fantasy_logs_round_team ON fantasy_round_logs(round_number, team_id);
      CREATE INDEX IF NOT EXISTS idx_fantasy_logs_round_game ON fantasy_round_logs(round_number, game_id);
      CREATE INDEX IF NOT EXISTS idx_fantasy_season_team ON fantasy_season_stats(season, team_id);
      CREATE INDEX IF NOT EXISTS idx_injuries_player ON injury_reports(player_id);
    `);
    this.migrateSchema();
  }

  private migrateSchema(): void {
    const ensureColumn = (table: "injury_reports" | "wire_items", column: string, ddl: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      }
    };
    ensureColumn("injury_reports", "source_url", "TEXT");
    ensureColumn("wire_items", "source_url", "TEXT");
  }

  private seedTeams(): void {
    const stmt = this.db.prepare(`
      INSERT INTO teams (
        id, nba_team_id, espn_team_id, full_name, city, conference, division, primary_color, secondary_color
      ) VALUES (
        @id, @nba_team_id, @espn_team_id, @full_name, @city, @conference, @division, @primary_color, @secondary_color
      )
      ON CONFLICT(id) DO NOTHING
    `);
    const tx = this.db.transaction(() => {
      for (const team of NBA_TEAMS) {
        stmt.run(team);
      }
    });
    tx();
  }

  private mapTeam(row: Record<string, unknown>): Team {
    return {
      id: String(row.id),
      nba_team_id: Number(row.nba_team_id),
      espn_team_id: Number(row.espn_team_id),
      full_name: String(row.full_name),
      city: String(row.city),
      conference: String(row.conference) as Conference,
      division: String(row.division),
      primary_color: String(row.primary_color),
      secondary_color: String(row.secondary_color),
      wins: Number(row.wins ?? 0),
      losses: Number(row.losses ?? 0),
      win_pct: Number(row.win_pct ?? 0),
      games_back: Number(row.games_back ?? 0),
      ortg: Number(row.ortg ?? 0),
      drtg: Number(row.drtg ?? 0),
      net_rtg: Number(row.net_rtg ?? 0),
      last_10: String(row.last_10 ?? "0-0"),
      streak: String(row.streak ?? "—"),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  private mapPlayer(row: Record<string, unknown>): Player {
    return {
      id: String(row.id),
      nba_player_id: row.nba_player_id != null ? Number(row.nba_player_id) : null,
      espn_player_id: row.espn_player_id != null ? Number(row.espn_player_id) : null,
      team_id: row.team_id != null ? String(row.team_id) : null,
      full_name: String(row.full_name),
      jersey_number: row.jersey_number != null ? String(row.jersey_number) : null,
      position: row.position != null ? String(row.position) : null,
      is_two_way: Boolean(row.is_two_way),
      contract_summary: safeJsonParse(row.contract_summary as string, {}),
      season_averages: safeJsonParse(row.season_averages as string, {}),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  private mapGame(row: Record<string, unknown>): Game {
    return {
      game_id: String(row.game_id),
      espn_event_id: row.espn_event_id != null ? String(row.espn_event_id) : null,
      season_stage: String(row.season_stage ?? "REGULAR"),
      game_date: String(row.game_date),
      start_time_utc: String(row.start_time_utc),
      arena_name: row.arena_name != null ? String(row.arena_name) : null,
      status: String(row.status) as Game["status"],
      period: Number(row.period ?? 0),
      game_clock: String(row.game_clock ?? "12:00"),
      shot_clock: Number(row.shot_clock ?? 24),
      is_clutch: Boolean(row.is_clutch),
      away_team_id: String(row.away_team_id),
      home_team_id: String(row.home_team_id),
      away_score: Number(row.away_score ?? 0),
      home_score: Number(row.home_score ?? 0),
      linescore: safeJsonParse(row.linescore as string, { away: [], home: [] }),
      lead_changes: Number(row.lead_changes ?? 0),
      max_lead: Number(row.max_lead ?? 0),
      lead_sparkline: safeJsonParse(row.lead_sparkline as string, []),
      latest_play: row.latest_play != null ? String(row.latest_play) : null,
      updated_at: String(row.updated_at ?? ""),
    };
  }

  private mapWire(row: Record<string, unknown>): WireItem {
    return {
      id: String(row.id),
      semantic_hash: String(row.semantic_hash),
      category: String(row.category) as WireCategory,
      priority_badge: String(row.priority_badge),
      headline_vi: String(row.headline_vi),
      summary_vi: String(row.summary_vi),
      related_teams: safeJsonParse(row.related_teams as string, []),
      related_players: safeJsonParse(row.related_players as string, []),
      primary_source: String(row.primary_source),
      source_url: row.source_url != null ? String(row.source_url) : null,
      corroborating_sources: safeJsonParse(row.corroborating_sources as string, []),
      corroborating_count: Number(row.corroborating_count ?? 1),
      published_at: String(row.published_at),
    };
  }

  async upsertTeams(teams: UpsertTeamInput[]): Promise<void> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE teams SET
        wins = COALESCE(@wins, wins),
        losses = COALESCE(@losses, losses),
        win_pct = COALESCE(@win_pct, win_pct),
        games_back = COALESCE(@games_back, games_back),
        ortg = COALESCE(@ortg, ortg),
        drtg = COALESCE(@drtg, drtg),
        last_10 = COALESCE(@last_10, last_10),
        streak = COALESCE(@streak, streak),
        updated_at = @updated_at
      WHERE id = @id
    `);
    const tx = this.db.transaction(() => {
      for (const t of teams) {
        stmt.run({
          id: t.id,
          wins: t.wins ?? null,
          losses: t.losses ?? null,
          win_pct: t.win_pct ?? null,
          games_back: t.games_back ?? null,
          ortg: t.ortg ?? null,
          drtg: t.drtg ?? null,
          last_10: t.last_10 ?? null,
          streak: t.streak ?? null,
          updated_at: now,
        });
      }
    });
    tx();
  }

  async getTeams(): Promise<Team[]> {
    const rows = this.db.prepare("SELECT * FROM teams ORDER BY id ASC").all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapTeam(r));
  }

  async getTeamById(id: string): Promise<Team | null> {
    const row = this.db.prepare("SELECT * FROM teams WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTeam(row) : null;
  }

  async getStandings(conference?: Conference): Promise<{ east: Team[]; west: Team[] }> {
    const rows = (
      conference
        ? this.db
            .prepare(
              "SELECT * FROM teams WHERE conference = ? ORDER BY win_pct DESC, wins DESC, net_rtg DESC",
            )
            .all(conference)
        : this.db
            .prepare("SELECT * FROM teams ORDER BY win_pct DESC, wins DESC, net_rtg DESC")
            .all()
    ) as Record<string, unknown>[];

    const mapped = rows.map((r) => this.mapTeam(r));
    return {
      east: mapped.filter((t) => t.conference === "EAST"),
      west: mapped.filter((t) => t.conference === "WEST"),
    };
  }

  async upsertPlayer(input: UpsertPlayerInput): Promise<Player> {
    const now = new Date().toISOString();
    let existing: Record<string, unknown> | undefined;

    if (input.nba_player_id != null) {
      existing = this.db
        .prepare("SELECT * FROM players WHERE nba_player_id = ?")
        .get(input.nba_player_id) as Record<string, unknown> | undefined;
    }
    if (!existing && input.espn_player_id != null) {
      existing = this.db
        .prepare("SELECT * FROM players WHERE espn_player_id = ?")
        .get(input.espn_player_id) as Record<string, unknown> | undefined;
    }
    if (!existing && input.full_name) {
      if (input.team_id) {
        existing = this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) AND team_id = ?")
          .get(input.full_name.trim(), input.team_id) as Record<string, unknown> | undefined;
      }
      if (!existing) {
        existing = this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) LIMIT 1")
          .get(input.full_name.trim()) as Record<string, unknown> | undefined;
      }
    }

    if (existing) {
      const mergedContract = {
        ...safeJsonParse<Record<string, unknown>>(existing.contract_summary as string, {}),
        ...(input.contract_summary ?? {}),
      };
      const mergedSeason = {
        ...safeJsonParse<Record<string, unknown>>(existing.season_averages as string, {}),
        ...(input.season_averages ?? {}),
      };
      this.db
        .prepare(
          `UPDATE players SET
            nba_player_id = COALESCE(@nba_player_id, nba_player_id),
            espn_player_id = COALESCE(@espn_player_id, espn_player_id),
            team_id = COALESCE(@team_id, team_id),
            full_name = @full_name,
            jersey_number = COALESCE(@jersey_number, jersey_number),
            position = COALESCE(@position, position),
            is_two_way = CASE WHEN @is_two_way = 1 THEN 1 ELSE is_two_way END,
            contract_summary = @contract_summary,
            season_averages = @season_averages,
            updated_at = @updated_at
          WHERE id = @id`,
        )
        .run({
          id: existing.id,
          nba_player_id: input.nba_player_id ?? null,
          espn_player_id: input.espn_player_id ?? null,
          team_id: input.team_id ?? null,
          full_name: input.full_name.trim(),
          jersey_number: input.jersey_number ?? null,
          position: input.position ?? null,
          is_two_way: input.is_two_way ? 1 : 0,
          contract_summary: JSON.stringify(mergedContract),
          season_averages: JSON.stringify(mergedSeason),
          updated_at: now,
        });
      const updated = this.db.prepare("SELECT * FROM players WHERE id = ?").get(existing.id) as Record<
        string,
        unknown
      >;
      return this.mapPlayer(updated);
    }

    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO players (
          id, nba_player_id, espn_player_id, team_id, full_name, jersey_number,
          position, is_two_way, contract_summary, season_averages, updated_at
        ) VALUES (
          @id, @nba_player_id, @espn_player_id, @team_id, @full_name, @jersey_number,
          @position, @is_two_way, @contract_summary, @season_averages, @updated_at
        )`,
      )
      .run({
        id,
        nba_player_id: input.nba_player_id ?? null,
        espn_player_id: input.espn_player_id ?? null,
        team_id: input.team_id ?? null,
        full_name: input.full_name.trim(),
        jersey_number: input.jersey_number ?? null,
        position: input.position ?? null,
        is_two_way: input.is_two_way ? 1 : 0,
        contract_summary: JSON.stringify(input.contract_summary ?? {}),
        season_averages: JSON.stringify(input.season_averages ?? {}),
        updated_at: now,
      });

    const created = this.db.prepare("SELECT * FROM players WHERE id = ?").get(id) as Record<
      string,
      unknown
    >;
    return this.mapPlayer(created);
  }

  async bulkUpdatePlayerTelemetry(patches: PlayerTelemetryPatch[]): Promise<number> {
    if (patches.length === 0) return 0;
    const now = new Date().toISOString();
    const selectStmt = this.db.prepare(
      "SELECT contract_summary, season_averages FROM players WHERE id = ?",
    );
    const updateStmt = this.db.prepare(
      `UPDATE players SET
        espn_player_id = COALESCE(@espn_player_id, espn_player_id),
        team_id = COALESCE(@team_id, team_id),
        jersey_number = COALESCE(@jersey_number, jersey_number),
        position = COALESCE(@position, position),
        is_two_way = CASE WHEN @is_two_way = 1 THEN 1 ELSE is_two_way END,
        contract_summary = @contract_summary,
        season_averages = @season_averages,
        updated_at = @updated_at
      WHERE id = @id`,
    );

    let updated = 0;
    const tx = this.db.transaction(() => {
      for (const p of patches) {
        const existing = selectStmt.get(p.player_id) as
          | { contract_summary?: string; season_averages?: string }
          | undefined;
        if (!existing) continue;
        const mergedContract = p.contract_summary
          ? {
              ...safeJsonParse<Record<string, unknown>>(existing.contract_summary, {}),
              ...p.contract_summary,
            }
          : safeJsonParse<Record<string, unknown>>(existing.contract_summary, {});
        const mergedSeason = p.season_averages
          ? {
              ...safeJsonParse<Record<string, unknown>>(existing.season_averages, {}),
              ...p.season_averages,
            }
          : safeJsonParse<Record<string, unknown>>(existing.season_averages, {});

        updateStmt.run({
          id: p.player_id,
          espn_player_id: p.espn_player_id ?? null,
          team_id: p.team_id ?? null,
          jersey_number: p.jersey_number ?? null,
          position: p.position ?? null,
          is_two_way: p.is_two_way ? 1 : 0,
          contract_summary: JSON.stringify(mergedContract),
          season_averages: JSON.stringify(mergedSeason),
          updated_at: now,
        });
        updated += 1;
      }
    });
    tx();
    return updated;
  }

  async getPlayerById(id: string): Promise<Player | null> {
    const row = this.db.prepare("SELECT * FROM players WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapPlayer(row) : null;
  }

  async getPlayerByEspnId(espnPlayerId: number): Promise<Player | null> {
    const row = this.db
      .prepare("SELECT * FROM players WHERE espn_player_id = ?")
      .get(espnPlayerId) as Record<string, unknown> | undefined;
    return row ? this.mapPlayer(row) : null;
  }

  async findPlayerByName(fullName: string, teamId?: string | null): Promise<Player | null> {
    const row = (
      teamId
        ? this.db
            .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) AND team_id = ?")
            .get(fullName.trim(), teamId)
        : this.db
            .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) LIMIT 1")
            .get(fullName.trim())
    ) as Record<string, unknown> | undefined;
    return row ? this.mapPlayer(row) : null;
  }

  async searchPlayers(query: string, limit = 20): Promise<Player[]> {
    const rows = this.db
      .prepare("SELECT * FROM players WHERE LOWER(full_name) LIKE LOWER(?) LIMIT ?")
      .all(`%${query.trim()}%`, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapPlayer(r));
  }

  async getAllPlayers(): Promise<Player[]> {
    const rows = this.db.prepare("SELECT * FROM players ORDER BY full_name ASC").all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapPlayer(r));
  }

  async upsertGame(input: UpsertGameInput): Promise<Game> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO games (
          game_id, espn_event_id, season_stage, game_date, start_time_utc, arena_name,
          status, period, game_clock, shot_clock, is_clutch, away_team_id, home_team_id,
          away_score, home_score, linescore, lead_changes, max_lead, lead_sparkline,
          latest_play, updated_at
        ) VALUES (
          @game_id, @espn_event_id, @season_stage, @game_date, @start_time_utc, @arena_name,
          @status, @period, @game_clock, @shot_clock, @is_clutch, @away_team_id, @home_team_id,
          @away_score, @home_score, @linescore, @lead_changes, @max_lead, @lead_sparkline,
          @latest_play, @updated_at
        )
        ON CONFLICT(game_id) DO UPDATE SET
          espn_event_id = COALESCE(excluded.espn_event_id, games.espn_event_id),
          season_stage = excluded.season_stage,
          game_date = excluded.game_date,
          start_time_utc = excluded.start_time_utc,
          arena_name = COALESCE(excluded.arena_name, games.arena_name),
          status = excluded.status,
          period = excluded.period,
          game_clock = excluded.game_clock,
          shot_clock = excluded.shot_clock,
          is_clutch = excluded.is_clutch,
          away_team_id = excluded.away_team_id,
          home_team_id = excluded.home_team_id,
          away_score = excluded.away_score,
          home_score = excluded.home_score,
          linescore = excluded.linescore,
          lead_changes = COALESCE(@lead_changes_opt, games.lead_changes),
          max_lead = COALESCE(@max_lead_opt, games.max_lead),
          lead_sparkline = CASE WHEN @has_sparkline = 1 THEN excluded.lead_sparkline ELSE games.lead_sparkline END,
          latest_play = COALESCE(excluded.latest_play, games.latest_play),
          updated_at = excluded.updated_at`,
      )
      .run({
        game_id: input.game_id,
        espn_event_id: input.espn_event_id ?? null,
        season_stage: input.season_stage ?? "REGULAR",
        game_date: input.game_date,
        start_time_utc: input.start_time_utc,
        arena_name: input.arena_name ?? null,
        status: input.status,
        period: input.period,
        game_clock: input.game_clock,
        shot_clock: input.shot_clock ?? 24,
        is_clutch: input.is_clutch ? 1 : 0,
        away_team_id: input.away_team_id,
        home_team_id: input.home_team_id,
        away_score: input.away_score,
        home_score: input.home_score,
        linescore: JSON.stringify(input.linescore ?? { away: [], home: [] }),
        lead_changes: input.lead_changes ?? 0,
        max_lead: input.max_lead ?? 0,
        lead_sparkline: JSON.stringify(input.lead_sparkline ?? []),
        latest_play: input.latest_play ?? null,
        updated_at: now,
        lead_changes_opt: input.lead_changes !== undefined ? input.lead_changes : null,
        max_lead_opt: input.max_lead !== undefined ? input.max_lead : null,
        has_sparkline: input.lead_sparkline && input.lead_sparkline.length > 0 ? 1 : 0,
      });

    const row = this.db
      .prepare("SELECT * FROM games WHERE game_id = ?")
      .get(input.game_id) as Record<string, unknown>;
    return this.mapGame(row);
  }

  async getGames(limit = 30): Promise<GameWithTeams[]> {
    const teams = await this.getTeams();
    const teamMap = new Map(teams.map((t) => [t.id, t]));
    const rows = this.db
      .prepare(
        `SELECT * FROM games
         ORDER BY
           CASE status
             WHEN 'LIVE' THEN 0
             WHEN 'HALFTIME' THEN 1
             WHEN 'SCHEDULED' THEN 2
             WHEN 'FINAL' THEN 3
             ELSE 4
           END ASC,
           game_date DESC,
           start_time_utc ASC
         LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];

    return rows
      .map((r) => {
        const g = this.mapGame(r);
        const away_team = teamMap.get(g.away_team_id);
        const home_team = teamMap.get(g.home_team_id);
        if (!away_team || !home_team) return null;
        return { ...g, away_team, home_team };
      })
      .filter((x): x is GameWithTeams => x !== null);
  }

  async getGameById(gameId: string): Promise<GameWithTeams | null> {
    const row = this.db.prepare("SELECT * FROM games WHERE game_id = ?").get(gameId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const g = this.mapGame(row);
    const away_team = await this.getTeamById(g.away_team_id);
    const home_team = await this.getTeamById(g.home_team_id);
    if (!away_team || !home_team) return null;
    return { ...g, away_team, home_team };
  }

  async upsertBoxScores(rows: UpsertBoxScoreInput[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO box_scores (
        game_id, player_id, team_id, is_starter, on_court, dnp_reason, minutes,
        pts, reb, ast, stl, blk, tov, pf, fgm, fga, fg3m, fg3a, ftm, fta,
        plus_minus, ts_pct, updated_at
      ) VALUES (
        @game_id, @player_id, @team_id, @is_starter, @on_court, @dnp_reason, @minutes,
        @pts, @reb, @ast, @stl, @blk, @tov, @pf, @fgm, @fga, @fg3m, @fg3a, @ftm, @fta,
        @plus_minus, @ts_pct, @updated_at
      )
      ON CONFLICT(game_id, player_id) DO UPDATE SET
        team_id = excluded.team_id,
        is_starter = excluded.is_starter,
        on_court = excluded.on_court,
        dnp_reason = excluded.dnp_reason,
        minutes = excluded.minutes,
        pts = excluded.pts,
        reb = excluded.reb,
        ast = excluded.ast,
        stl = excluded.stl,
        blk = excluded.blk,
        tov = excluded.tov,
        pf = excluded.pf,
        fgm = excluded.fgm,
        fga = excluded.fga,
        fg3m = excluded.fg3m,
        fg3a = excluded.fg3a,
        ftm = excluded.ftm,
        fta = excluded.fta,
        plus_minus = excluded.plus_minus,
        ts_pct = excluded.ts_pct,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        stmt.run({
          ...r,
          is_starter: r.is_starter ? 1 : 0,
          on_court: r.on_court ? 1 : 0,
          updated_at: now,
        });
      }
    });
    tx();
  }

  async getBoxScoresForGame(gameId: string): Promise<BoxScoreRow[]> {
    const rows = this.db
      .prepare(
        `SELECT b.*, p.full_name as player_name, p.jersey_number, p.position, p.is_two_way, p.espn_player_id
         FROM box_scores b
         JOIN players p ON p.id = b.player_id
         WHERE b.game_id = ?
         ORDER BY b.team_id ASC, b.is_starter DESC, b.dnp_reason IS NOT NULL ASC, b.pts DESC, p.full_name ASC`,
      )
      .all(gameId) as Record<string, unknown>[];

    return rows.map((r) => ({
      game_id: String(r.game_id),
      player_id: String(r.player_id),
      team_id: String(r.team_id),
      is_starter: Boolean(r.is_starter),
      on_court: Boolean(r.on_court),
      dnp_reason: r.dnp_reason != null ? String(r.dnp_reason) : null,
      minutes: String(r.minutes ?? "00:00"),
      pts: Number(r.pts ?? 0),
      reb: Number(r.reb ?? 0),
      ast: Number(r.ast ?? 0),
      stl: Number(r.stl ?? 0),
      blk: Number(r.blk ?? 0),
      tov: Number(r.tov ?? 0),
      pf: Number(r.pf ?? 0),
      fgm: Number(r.fgm ?? 0),
      fga: Number(r.fga ?? 0),
      fg3m: Number(r.fg3m ?? 0),
      fg3a: Number(r.fg3a ?? 0),
      ftm: Number(r.ftm ?? 0),
      fta: Number(r.fta ?? 0),
      plus_minus: Number(r.plus_minus ?? 0),
      ts_pct: Number(r.ts_pct ?? 0),
      updated_at: String(r.updated_at ?? ""),
      player_name: String(r.player_name ?? "Unknown"),
      jersey_number: r.jersey_number != null ? String(r.jersey_number) : null,
      position: r.position != null ? String(r.position) : null,
      is_two_way: Boolean(r.is_two_way),
      espn_player_id: r.espn_player_id != null ? Number(r.espn_player_id) : null,
    }));
  }

  async getRecentBoxScoreForPlayer(playerId: string): Promise<BoxScoreRow | null> {
    const r = this.db
      .prepare(
        `SELECT b.*, p.full_name as player_name, p.jersey_number, p.position, p.is_two_way, p.espn_player_id
         FROM box_scores b
         JOIN players p ON p.id = b.player_id
         WHERE b.player_id = ?
         ORDER BY b.updated_at DESC
         LIMIT 1`,
      )
      .get(playerId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      game_id: String(r.game_id),
      player_id: String(r.player_id),
      team_id: String(r.team_id),
      is_starter: Boolean(r.is_starter),
      on_court: Boolean(r.on_court),
      dnp_reason: r.dnp_reason != null ? String(r.dnp_reason) : null,
      minutes: String(r.minutes ?? "00:00"),
      pts: Number(r.pts ?? 0),
      reb: Number(r.reb ?? 0),
      ast: Number(r.ast ?? 0),
      stl: Number(r.stl ?? 0),
      blk: Number(r.blk ?? 0),
      tov: Number(r.tov ?? 0),
      pf: Number(r.pf ?? 0),
      fgm: Number(r.fgm ?? 0),
      fga: Number(r.fga ?? 0),
      fg3m: Number(r.fg3m ?? 0),
      fg3a: Number(r.fg3a ?? 0),
      ftm: Number(r.ftm ?? 0),
      fta: Number(r.fta ?? 0),
      plus_minus: Number(r.plus_minus ?? 0),
      ts_pct: Number(r.ts_pct ?? 0),
      updated_at: String(r.updated_at ?? ""),
      player_name: String(r.player_name ?? "Unknown"),
      jersey_number: r.jersey_number != null ? String(r.jersey_number) : null,
      position: r.position != null ? String(r.position) : null,
      is_two_way: Boolean(r.is_two_way),
      espn_player_id: r.espn_player_id != null ? Number(r.espn_player_id) : null,
    };
  }

  async upsertInjuryReports(reports: UpsertInjuryInput[]): Promise<void> {
    if (reports.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO injury_reports (
        id, player_id, team_id, report_date, status, injury_detail, source_name, source_url, reported_at
      ) VALUES (
        @id, @player_id, @team_id, @report_date, @status, @injury_detail, @source_name, @source_url, @reported_at
      )
      ON CONFLICT(player_id, report_date, status, injury_detail) DO UPDATE SET
        team_id = excluded.team_id,
        source_name = CASE
          WHEN injury_reports.source_name = 'NBA Official PDF' THEN injury_reports.source_name
          ELSE excluded.source_name
        END,
        source_url = COALESCE(excluded.source_url, injury_reports.source_url),
        reported_at = excluded.reported_at
    `);
    const tx = this.db.transaction(() => {
      for (const r of reports) {
        stmt.run({
          id: crypto.randomUUID(),
          ...r,
          source_url: r.source_url ?? null,
          reported_at: now,
        });
      }
    });
    tx();
  }

  private mapInjuryRow(r: Record<string, unknown>): InjuryReport {
    return {
      id: String(r.id),
      player_id: String(r.player_id),
      team_id: String(r.team_id),
      report_date: String(r.report_date),
      status: String(r.status) as InjuryStatus,
      injury_detail: String(r.injury_detail),
      source_name: String(r.source_name),
      source_url: r.source_url != null ? String(r.source_url) : null,
      reported_at: String(r.reported_at),
      player_name: r.player_name ? String(r.player_name) : undefined,
      jersey_number: r.jersey_number != null ? String(r.jersey_number) : null,
      position: r.position != null ? String(r.position) : null,
      team_full_name: r.team_full_name ? String(r.team_full_name) : undefined,
      team_color: r.team_color ? String(r.team_color) : undefined,
    };
  }

  async getInjuries(filters?: {
    teamId?: string;
    status?: InjuryStatus | "ALL";
    source?: string;
    query?: string;
    limit?: number;
  }): Promise<InjuryReport[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.teamId && filters.teamId !== "ALL") {
      clauses.push("ir.team_id = ?");
      params.push(filters.teamId);
    }
    if (filters?.status && filters.status !== "ALL") {
      clauses.push("ir.status = ?");
      params.push(filters.status);
    }
    if (filters?.source && filters.source !== "ALL") {
      clauses.push("ir.source_name = ?");
      params.push(filters.source);
    }
    if (filters?.query && filters.query.trim()) {
      clauses.push(
        "(LOWER(p.full_name) LIKE LOWER(?) OR LOWER(ir.injury_detail) LIKE LOWER(?) OR LOWER(t.full_name) LIKE LOWER(?))",
      );
      const q = `%${filters.query.trim()}%`;
      params.push(q, q, q);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ?? 500;

    const rows = this.db
      .prepare(
        `SELECT ir.*, p.full_name as player_name, p.jersey_number, p.position,
                t.full_name as team_full_name, t.primary_color as team_color
         FROM injury_reports ir
         JOIN players p ON p.id = ir.player_id
         LEFT JOIN teams t ON t.id = ir.team_id
         ${whereSql}
         ORDER BY
           CASE ir.source_name WHEN 'NBA Official PDF' THEN 0 ELSE 1 END ASC,
           ir.report_date DESC,
           ir.reported_at DESC`,
      )
      .all(...params) as Record<string, unknown>[];

    const byPlayer = new Map<string, InjuryReport>();
    for (const r of rows) {
      const mapped = this.mapInjuryRow(r);
      const existing = byPlayer.get(mapped.player_id);
      if (!existing) {
        byPlayer.set(mapped.player_id, mapped);
      } else {
        // Preserve long-term / return tag if existing row lacks it
        const existingTagged = /^\[(?:OUT FOR SEASON|LONG-TERM|Est\. Return:)/i.test(
          existing.injury_detail,
        );
        const mappedTagMatch = /^(\[(?:OUT FOR SEASON|LONG-TERM|Est\. Return:)[^\]]*\])\s*/i.exec(
          mapped.injury_detail,
        );
        if (!existingTagged && mappedTagMatch) {
          existing.injury_detail = `${mappedTagMatch[1]} ${existing.injury_detail}`;
        }
        if (!existing.source_url && mapped.source_url) {
          existing.source_url = mapped.source_url;
        }
      }
    }

    const statusRank: Record<InjuryStatus, number> = {
      OUT: 0,
      DOUBTFUL: 1,
      QUESTIONABLE: 2,
      PROBABLE: 3,
      AVAILABLE: 4,
    };

    return Array.from(byPlayer.values())
      .sort((a, b) => {
        const sDiff = (statusRank[a.status] ?? 5) - (statusRank[b.status] ?? 5);
        if (sDiff !== 0) return sDiff;
        const dDiff = b.report_date.localeCompare(a.report_date);
        if (dDiff !== 0) return dDiff;
        const tDiff = a.team_id.localeCompare(b.team_id);
        if (tDiff !== 0) return tDiff;
        return (a.player_name ?? "").localeCompare(b.player_name ?? "");
      })
      .slice(0, limit);
  }

  async getInjuriesForMatchup(awayTeamId: string, homeTeamId: string): Promise<InjuryReport[]> {
    const rows = this.db
      .prepare(
        `SELECT ir.*, p.full_name as player_name, p.jersey_number, p.position,
                t.full_name as team_full_name, t.primary_color as team_color
         FROM injury_reports ir
         JOIN players p ON p.id = ir.player_id
         LEFT JOIN teams t ON t.id = ir.team_id
         WHERE ir.team_id IN (?, ?)
         ORDER BY
           ir.report_date DESC,
           CASE ir.source_name WHEN 'NBA Official PDF' THEN 0 ELSE 1 END ASC,
           CASE ir.status
             WHEN 'OUT' THEN 0
             WHEN 'DOUBTFUL' THEN 1
             WHEN 'QUESTIONABLE' THEN 2
             WHEN 'PROBABLE' THEN 3
             ELSE 4
           END ASC,
           p.full_name ASC`,
      )
      .all(awayTeamId, homeTeamId) as Record<string, unknown>[];

    // Deduplicate by player_id keeping highest priority / latest report
    const seen = new Set<string>();
    const out: InjuryReport[] = [];
    for (const r of rows) {
      const mapped = this.mapInjuryRow(r);
      if (seen.has(mapped.player_id)) continue;
      seen.add(mapped.player_id);
      out.push(mapped);
    }
    return out;
  }

  async getInjuriesForPlayer(playerId: string): Promise<InjuryReport[]> {
    const rows = this.db
      .prepare(
        `SELECT ir.*, p.full_name as player_name, p.jersey_number, p.position,
                t.full_name as team_full_name, t.primary_color as team_color
         FROM injury_reports ir
         JOIN players p ON p.id = ir.player_id
         LEFT JOIN teams t ON t.id = ir.team_id
         WHERE ir.player_id = ?
         ORDER BY ir.report_date DESC, ir.reported_at DESC
         LIMIT 5`,
      )
      .all(playerId) as Record<string, unknown>[];
    return rows.map((r) => this.mapInjuryRow(r));
  }

  async findWireItemByHashWithinHours(
    semanticHash: string,
    hours: number,
  ): Promise<WireItem | null> {
    const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const row = this.db
      .prepare("SELECT * FROM wire_items WHERE semantic_hash = ? AND published_at >= ?")
      .get(semanticHash, cutoff) as Record<string, unknown> | undefined;
    return row ? this.mapWire(row) : null;
  }

  async insertWireItem(input: InsertWireItemInput): Promise<WireItem> {
    const id = crypto.randomUUID();
    const publishedAt = input.published_at ?? new Date().toISOString();
    const sources = input.corroborating_sources?.length
      ? Array.from(new Set(input.corroborating_sources))
      : [input.primary_source];
    const count = input.corroborating_count ?? sources.length;

    this.db
      .prepare(
        `INSERT INTO wire_items (
          id, semantic_hash, category, priority_badge, headline_vi, summary_vi,
          related_teams, related_players, primary_source, source_url, corroborating_sources,
          corroborating_count, published_at
        ) VALUES (
          @id, @semantic_hash, @category, @priority_badge, @headline_vi, @summary_vi,
          @related_teams, @related_players, @primary_source, @source_url, @corroborating_sources,
          @corroborating_count, @published_at
        )
        ON CONFLICT(semantic_hash) DO UPDATE SET
          headline_vi = excluded.headline_vi,
          summary_vi = excluded.summary_vi,
          source_url = COALESCE(excluded.source_url, wire_items.source_url)`,
      )
      .run({
        id,
        semantic_hash: input.semantic_hash,
        category: input.category,
        priority_badge: input.priority_badge,
        headline_vi: input.headline_vi,
        summary_vi: input.summary_vi,
        related_teams: JSON.stringify(input.related_teams ?? []),
        related_players: JSON.stringify(input.related_players ?? []),
        primary_source: input.primary_source,
        source_url: input.source_url ?? null,
        corroborating_sources: JSON.stringify(sources),
        corroborating_count: count,
        published_at: publishedAt,
      });

    const row = this.db
      .prepare("SELECT * FROM wire_items WHERE semantic_hash = ?")
      .get(input.semantic_hash) as Record<string, unknown>;
    return this.mapWire(row);
  }

  async incrementWireCorroboration(
    id: string,
    source: string,
    sourceUrl?: string | null,
  ): Promise<{ item: WireItem; incremented: boolean }> {
    const row = this.db.prepare("SELECT * FROM wire_items WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new Error(`WireItem ${id} not found`);
    }
    const current = this.mapWire(row);
    const normalizedSource = source.trim();
    const alreadyHas = current.corroborating_sources.some(
      (s) => s.toLowerCase() === normalizedSource.toLowerCase(),
    );

    if (alreadyHas) {
      if (!current.source_url && sourceUrl) {
        this.db.prepare("UPDATE wire_items SET source_url = ? WHERE id = ?").run(sourceUrl, id);
        const backfilled = this.db
          .prepare("SELECT * FROM wire_items WHERE id = ?")
          .get(id) as Record<string, unknown>;
        return { item: this.mapWire(backfilled), incremented: false };
      }
      return { item: current, incremented: false };
    }

    const updatedSources = [...current.corroborating_sources, normalizedSource];
    const updatedCount = current.corroborating_count + 1;

    this.db
      .prepare(
        `UPDATE wire_items SET
          corroborating_sources = ?,
          corroborating_count = ?,
          source_url = COALESCE(source_url, ?)
         WHERE id = ?`,
      )
      .run(JSON.stringify(updatedSources), updatedCount, sourceUrl ?? null, id);

    const updatedRow = this.db
      .prepare("SELECT * FROM wire_items WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return { item: this.mapWire(updatedRow), incremented: true };
  }

  async getWireItems(filters?: {
    category?: WireCategory | "ALL";
    query?: string;
    limit?: number;
  }): Promise<WireItem[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.category && filters.category !== "ALL") {
      clauses.push("category = ?");
      params.push(filters.category);
    }
    if (filters?.query && filters.query.trim()) {
      const q = `%${filters.query.trim()}%`;
      clauses.push(
        "(LOWER(headline_vi) LIKE LOWER(?) OR LOWER(summary_vi) LIKE LOWER(?) OR LOWER(related_teams) LIKE LOWER(?) OR LOWER(primary_source) LIKE LOWER(?))",
      );
      params.push(q, q, q, q);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ?? 60;
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM wire_items ${whereSql}
         ORDER BY published_at DESC
         LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];

    return rows.map((r) => this.mapWire(r));
  }

  async upsertPipelineHealth(input: UpsertPipelineHealthInput): Promise<PipelineHealth> {
    this.db
      .prepare(
        `INSERT INTO pipeline_health (
          worker_name, active_provider, consecutive_failures, last_latency_ms,
          fallback_until, last_success_at, last_error
        ) VALUES (
          @worker_name, @active_provider, @consecutive_failures, @last_latency_ms,
          @fallback_until, @last_success_at, @last_error
        )
        ON CONFLICT(worker_name) DO UPDATE SET
          active_provider = excluded.active_provider,
          consecutive_failures = excluded.consecutive_failures,
          last_latency_ms = excluded.last_latency_ms,
          fallback_until = excluded.fallback_until,
          last_success_at = COALESCE(excluded.last_success_at, pipeline_health.last_success_at),
          last_error = excluded.last_error`,
      )
      .run(input);

    const row = this.db
      .prepare("SELECT * FROM pipeline_health WHERE worker_name = ?")
      .get(input.worker_name) as Record<string, unknown>;
    return {
      worker_name: String(row.worker_name),
      active_provider: String(row.active_provider) as PipelineHealth["active_provider"],
      consecutive_failures: Number(row.consecutive_failures ?? 0),
      last_latency_ms: Number(row.last_latency_ms ?? 0),
      fallback_until: row.fallback_until != null ? String(row.fallback_until) : null,
      last_success_at: row.last_success_at != null ? String(row.last_success_at) : null,
      last_error: row.last_error != null ? String(row.last_error) : null,
    };
  }

  async getPipelineHealth(workerName: string): Promise<PipelineHealth | null> {
    const row = this.db
      .prepare("SELECT * FROM pipeline_health WHERE worker_name = ?")
      .get(workerName) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      worker_name: String(row.worker_name),
      active_provider: String(row.active_provider) as PipelineHealth["active_provider"],
      consecutive_failures: Number(row.consecutive_failures ?? 0),
      last_latency_ms: Number(row.last_latency_ms ?? 0),
      fallback_until: row.fallback_until != null ? String(row.fallback_until) : null,
      last_success_at: row.last_success_at != null ? String(row.last_success_at) : null,
      last_error: row.last_error != null ? String(row.last_error) : null,
    };
  }

  async getAllPipelineHealth(): Promise<PipelineHealth[]> {
    const rows = this.db
      .prepare("SELECT * FROM pipeline_health ORDER BY worker_name ASC")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      worker_name: String(row.worker_name),
      active_provider: String(row.active_provider) as PipelineHealth["active_provider"],
      consecutive_failures: Number(row.consecutive_failures ?? 0),
      last_latency_ms: Number(row.last_latency_ms ?? 0),
      fallback_until: row.fallback_until != null ? String(row.fallback_until) : null,
      last_success_at: row.last_success_at != null ? String(row.last_success_at) : null,
      last_error: row.last_error != null ? String(row.last_error) : null,
    }));
  }

  async getDbStats(): Promise<DbStats> {
    const count = (table: string): number => {
      const r = this.db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number };
      return Number(r.c);
    };
    return {
      teams: count("teams"),
      players: count("players"),
      games: count("games"),
      box_scores: count("box_scores"),
      injury_reports: count("injury_reports"),
      wire_items: count("wire_items"),
      pipeline_health: count("pipeline_health"),
    };
  }

  async upsertFantasyRoundGames(games: Omit<FantasyRoundGame, "updated_at">[]): Promise<void> {
    if (games.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO fantasy_round_games (
        round_number, game_id, espn_event_id, game_date, start_time_utc, status,
        away_team_id, home_team_id, away_score, home_score, updated_at
      ) VALUES (
        @round_number, @game_id, @espn_event_id, @game_date, @start_time_utc, @status,
        @away_team_id, @home_team_id, @away_score, @home_score, @updated_at
      )
      ON CONFLICT(round_number, game_id) DO UPDATE SET
        status = excluded.status,
        away_score = excluded.away_score,
        home_score = excluded.home_score,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const g of games) {
        stmt.run({ ...g, updated_at: now });
      }
    });
    tx();
  }

  async getFantasyRoundGames(roundNumber: number): Promise<FantasyRoundGame[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM fantasy_round_games
         WHERE round_number = ?
         ORDER BY game_date ASC, start_time_utc ASC`,
      )
      .all(roundNumber) as Record<string, unknown>[];
    return rows.map((r) => ({
      round_number: Number(r.round_number),
      game_id: String(r.game_id),
      espn_event_id: String(r.espn_event_id),
      game_date: String(r.game_date),
      start_time_utc: String(r.start_time_utc),
      status: String(r.status) as GameStatus,
      away_team_id: String(r.away_team_id),
      home_team_id: String(r.home_team_id),
      away_score: Number(r.away_score ?? 0),
      home_score: Number(r.home_score ?? 0),
      updated_at: String(r.updated_at ?? ""),
    }));
  }

  async upsertFantasyRoundLogs(logs: Omit<FantasyGameLog, "updated_at">[]): Promise<void> {
    if (logs.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO fantasy_round_logs (
        round_number, game_id, game_date, player_key, player_id, player_name, team_id,
        opponent_id, position, is_starter, minutes, pts, reb, ast, stl, blk, tov,
        fgm, fga, fg3m, fg3a, ftm, fta, plus_minus, dd, td,
        fpts_yahoo, fpts_espn, fpts_sleeper, updated_at
      ) VALUES (
        @round_number, @game_id, @game_date, @player_key, @player_id, @player_name, @team_id,
        @opponent_id, @position, @is_starter, @minutes, @pts, @reb, @ast, @stl, @blk, @tov,
        @fgm, @fga, @fg3m, @fg3a, @ftm, @fta, @plus_minus, @dd, @td,
        @fpts_yahoo, @fpts_espn, @fpts_sleeper, @updated_at
      )
      ON CONFLICT(round_number, game_id, player_key) DO UPDATE SET
        player_id = COALESCE(excluded.player_id, fantasy_round_logs.player_id),
        player_name = excluded.player_name,
        team_id = excluded.team_id,
        position = COALESCE(excluded.position, fantasy_round_logs.position),
        is_starter = excluded.is_starter,
        minutes = excluded.minutes,
        pts = excluded.pts,
        reb = excluded.reb,
        ast = excluded.ast,
        stl = excluded.stl,
        blk = excluded.blk,
        tov = excluded.tov,
        fgm = excluded.fgm,
        fga = excluded.fga,
        fg3m = excluded.fg3m,
        fg3a = excluded.fg3a,
        ftm = excluded.ftm,
        fta = excluded.fta,
        plus_minus = excluded.plus_minus,
        dd = excluded.dd,
        td = excluded.td,
        fpts_yahoo = excluded.fpts_yahoo,
        fpts_espn = excluded.fpts_espn,
        fpts_sleeper = excluded.fpts_sleeper,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const l of logs) {
        stmt.run({
          ...l,
          player_id: l.player_id ?? null,
          position: l.position ?? null,
          is_starter: l.is_starter ? 1 : 0,
          updated_at: now,
        });
      }
    });
    tx();
  }

  async getFantasyRoundLogs(roundNumber: number): Promise<FantasyGameLog[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM fantasy_round_logs
         WHERE round_number = ?
         ORDER BY game_date ASC, pts DESC`,
      )
      .all(roundNumber) as Record<string, unknown>[];
    return rows.map((r) => ({
      round_number: Number(r.round_number),
      game_id: String(r.game_id),
      game_date: String(r.game_date),
      player_key: String(r.player_key),
      player_id: r.player_id != null ? String(r.player_id) : null,
      player_name: String(r.player_name),
      team_id: String(r.team_id),
      opponent_id: String(r.opponent_id),
      position: r.position != null ? String(r.position) : null,
      is_starter: Boolean(r.is_starter),
      minutes: String(r.minutes ?? "00:00"),
      pts: Number(r.pts ?? 0),
      reb: Number(r.reb ?? 0),
      ast: Number(r.ast ?? 0),
      stl: Number(r.stl ?? 0),
      blk: Number(r.blk ?? 0),
      tov: Number(r.tov ?? 0),
      fgm: Number(r.fgm ?? 0),
      fga: Number(r.fga ?? 0),
      fg3m: Number(r.fg3m ?? 0),
      fg3a: Number(r.fg3a ?? 0),
      ftm: Number(r.ftm ?? 0),
      fta: Number(r.fta ?? 0),
      plus_minus: Number(r.plus_minus ?? 0),
      dd: Number(r.dd ?? 0),
      td: Number(r.td ?? 0),
      fpts_yahoo: Number(r.fpts_yahoo ?? 0),
      fpts_espn: Number(r.fpts_espn ?? 0),
      fpts_sleeper: Number(r.fpts_sleeper ?? 0),
      updated_at: String(r.updated_at ?? ""),
    }));
  }

  async getCachedFantasyFinalGameIds(roundNumber: number): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT l.game_id as game_id
         FROM fantasy_round_logs l
         JOIN fantasy_round_games g
           ON g.round_number = l.round_number AND g.game_id = l.game_id
         WHERE l.round_number = ? AND g.status = 'FINAL'`,
      )
      .all(roundNumber) as Array<{ game_id: string }>;
    return rows.map((r) => String(r.game_id));
  }

  async upsertFantasySeasonStats(rows: Omit<FantasySeasonStatRow, "updated_at">[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO fantasy_season_stats (
        season, player_key, player_id, espn_player_id, player_name, team_id, position,
        gp, total_min, avg_min, pts, reb, ast, stl, blk, tov,
        fgm, fga, fg3m, fg3a, ftm, fta, dd, td,
        fpts_yahoo, fpts_espn, fpts_sleeper, updated_at
      ) VALUES (
        @season, @player_key, @player_id, @espn_player_id, @player_name, @team_id, @position,
        @gp, @total_min, @avg_min, @pts, @reb, @ast, @stl, @blk, @tov,
        @fgm, @fga, @fg3m, @fg3a, @ftm, @fta, @dd, @td,
        @fpts_yahoo, @fpts_espn, @fpts_sleeper, @updated_at
      )
      ON CONFLICT(season, player_key) DO UPDATE SET
        player_id = COALESCE(excluded.player_id, fantasy_season_stats.player_id),
        espn_player_id = COALESCE(excluded.espn_player_id, fantasy_season_stats.espn_player_id),
        player_name = excluded.player_name,
        team_id = excluded.team_id,
        position = COALESCE(excluded.position, fantasy_season_stats.position),
        gp = excluded.gp,
        total_min = excluded.total_min,
        avg_min = excluded.avg_min,
        pts = excluded.pts,
        reb = excluded.reb,
        ast = excluded.ast,
        stl = excluded.stl,
        blk = excluded.blk,
        tov = excluded.tov,
        fgm = excluded.fgm,
        fga = excluded.fga,
        fg3m = excluded.fg3m,
        fg3a = excluded.fg3a,
        ftm = excluded.ftm,
        fta = excluded.fta,
        dd = excluded.dd,
        td = excluded.td,
        fpts_yahoo = excluded.fpts_yahoo,
        fpts_espn = excluded.fpts_espn,
        fpts_sleeper = excluded.fpts_sleeper,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        stmt.run({
          ...r,
          player_id: r.player_id ?? null,
          espn_player_id: r.espn_player_id ?? null,
          position: r.position ?? null,
          updated_at: now,
        });
      }
    });
    tx();
  }

  async getFantasySeasonStats(season: string): Promise<FantasySeasonStatRow[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM fantasy_season_stats
         WHERE season = ?
         ORDER BY fpts_yahoo DESC, pts DESC`,
      )
      .all(season) as Record<string, unknown>[];
    return rows.map((r) => ({
      season: String(r.season),
      player_key: String(r.player_key),
      player_id: r.player_id != null ? String(r.player_id) : null,
      espn_player_id: r.espn_player_id != null ? Number(r.espn_player_id) : null,
      player_name: String(r.player_name),
      team_id: String(r.team_id),
      position: r.position != null ? String(r.position) : null,
      gp: Number(r.gp ?? 0),
      total_min: Number(r.total_min ?? 0),
      avg_min: Number(r.avg_min ?? 0),
      pts: Number(r.pts ?? 0),
      reb: Number(r.reb ?? 0),
      ast: Number(r.ast ?? 0),
      stl: Number(r.stl ?? 0),
      blk: Number(r.blk ?? 0),
      tov: Number(r.tov ?? 0),
      fgm: Number(r.fgm ?? 0),
      fga: Number(r.fga ?? 0),
      fg3m: Number(r.fg3m ?? 0),
      fg3a: Number(r.fg3a ?? 0),
      ftm: Number(r.ftm ?? 0),
      fta: Number(r.fta ?? 0),
      dd: Number(r.dd ?? 0),
      td: Number(r.td ?? 0),
      fpts_yahoo: Number(r.fpts_yahoo ?? 0),
      fpts_espn: Number(r.fpts_espn ?? 0),
      fpts_sleeper: Number(r.fpts_sleeper ?? 0),
      updated_at: String(r.updated_at ?? ""),
    }));
  }

  async getSyncState<T>(key: string): Promise<T | null> {
    const row = this.db
      .prepare("SELECT value FROM scheduler_state WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    if (!row?.value) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  async setSyncState<T>(key: string, value: T): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO scheduler_state (key, value, updated_at)
         VALUES (@key, @value, @updated_at)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run({
        key,
        value: JSON.stringify(value),
        updated_at: now,
      });
  }

  close(): void {
    this.db.close();
  }
}
