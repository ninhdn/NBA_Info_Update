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

function stableJsonNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableJsonNormalize);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v !== undefined) {
        sorted[key] = stableJsonNormalize(v);
      }
    }
    return sorted;
  }
  return value;
}

function stableJsonStringify(value: unknown): string {
  return JSON.stringify(stableJsonNormalize(value));
}

const BATCH_CHUNK_SIZE = 50;
const TEAMS_CACHE_TTL_MS = 5 * 60_000;

interface D1IsolateCache {
  teamsSeeded: boolean;
  teams: { data: Team[]; byId: Map<string, Team>; fetchedAt: number } | null;
}

const globalForD1Cache = globalThis as unknown as {
  __courtWireD1IsolateCache?: D1IsolateCache;
};

function getD1IsolateCache(): D1IsolateCache {
  if (!globalForD1Cache.__courtWireD1IsolateCache) {
    globalForD1Cache.__courtWireD1IsolateCache = {
      teamsSeeded: false,
      teams: null,
    };
  }
  return globalForD1Cache.__courtWireD1IsolateCache;
}

export class D1Repository implements CourtWireRepository {
  public readonly adapterName = "d1" as const;
  private db: D1Database;
  private seededPromise: Promise<void> | null = null;

  constructor(db: D1Database) {
    this.db = db;
  }

  private async ensureSeeded(): Promise<void> {
    const cache = getD1IsolateCache();
    if (cache.teamsSeeded) return;
    if (this.seededPromise) return this.seededPromise;

    this.seededPromise = (async () => {
      const row = await this.db
        .prepare("SELECT COUNT(*) as c FROM teams")
        .first<{ c: number }>();
      if (Number(row?.c ?? 0) < NBA_TEAMS.length) {
        const stmt = this.db.prepare(`
          INSERT OR IGNORE INTO teams (
            id, nba_team_id, espn_team_id, full_name, city, conference, division, primary_color, secondary_color
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const statements = NBA_TEAMS.map((t) =>
          stmt.bind(
            t.id,
            t.nba_team_id,
            t.espn_team_id,
            t.full_name,
            t.city,
            t.conference,
            t.division,
            t.primary_color,
            t.secondary_color,
          ),
        );
        await this.batchChunked(statements);
      }
      cache.teamsSeeded = true;
    })().finally(() => {
      this.seededPromise = null;
    });

    return this.seededPromise;
  }

  private async batchChunked(statements: D1PreparedStatement[]): Promise<void> {
    for (let i = 0; i < statements.length; i += BATCH_CHUNK_SIZE) {
      const chunk = statements.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length > 0) {
        await this.db.batch(chunk);
      }
    }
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

  async upsertTeams(teams: UpsertTeamInput[]): Promise<void> {
    await this.ensureSeeded();
    if (teams.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE teams SET
        wins = COALESCE(?, wins),
        losses = COALESCE(?, losses),
        win_pct = COALESCE(?, win_pct),
        games_back = COALESCE(?, games_back),
        ortg = COALESCE(?, ortg),
        drtg = COALESCE(?, drtg),
        last_10 = COALESCE(?, last_10),
        streak = COALESCE(?, streak),
        updated_at = ?
      WHERE id = ?
        AND (
          COALESCE(?, wins) IS NOT wins
          OR COALESCE(?, losses) IS NOT losses
          OR COALESCE(?, win_pct) IS NOT win_pct
          OR COALESCE(?, games_back) IS NOT games_back
          OR COALESCE(?, ortg) IS NOT ortg
          OR COALESCE(?, drtg) IS NOT drtg
          OR COALESCE(?, last_10) IS NOT last_10
          OR COALESCE(?, streak) IS NOT streak
        )
    `);
    const statements = teams.map((t) =>
      stmt.bind(
        t.wins ?? null,
        t.losses ?? null,
        t.win_pct ?? null,
        t.games_back ?? null,
        t.ortg ?? null,
        t.drtg ?? null,
        t.last_10 ?? null,
        t.streak ?? null,
        now,
        t.id,
        t.wins ?? null,
        t.losses ?? null,
        t.win_pct ?? null,
        t.games_back ?? null,
        t.ortg ?? null,
        t.drtg ?? null,
        t.last_10 ?? null,
        t.streak ?? null,
      ),
    );
    await this.batchChunked(statements);
    getD1IsolateCache().teams = null;
  }

  async getTeams(): Promise<Team[]> {
    await this.ensureSeeded();
    const cache = getD1IsolateCache();
    const now = Date.now();
    if (cache.teams && now - cache.teams.fetchedAt < TEAMS_CACHE_TTL_MS) {
      return cache.teams.data;
    }
    const { results } = await this.db
      .prepare("SELECT * FROM teams ORDER BY id ASC")
      .all<Record<string, unknown>>();
    const mapped = (results ?? []).map((r) => this.mapTeam(r));
    cache.teams = {
      data: mapped,
      byId: new Map(mapped.map((t) => [t.id, t])),
      fetchedAt: now,
    };
    return mapped;
  }

  async getTeamById(id: string): Promise<Team | null> {
    await this.ensureSeeded();
    const cache = getD1IsolateCache();
    const now = Date.now();
    if (cache.teams && now - cache.teams.fetchedAt < TEAMS_CACHE_TTL_MS) {
      return cache.teams.byId.get(id) ?? null;
    }
    const row = await this.db
      .prepare("SELECT * FROM teams WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    return row ? this.mapTeam(row) : null;
  }

  async getStandings(conference?: Conference): Promise<{ east: Team[]; west: Team[] }> {
    await this.ensureSeeded();
    const res = conference
      ? await this.db
          .prepare(
            "SELECT * FROM teams WHERE conference = ? ORDER BY win_pct DESC, wins DESC, net_rtg DESC",
          )
          .bind(conference)
          .all<Record<string, unknown>>()
      : await this.db
          .prepare("SELECT * FROM teams ORDER BY win_pct DESC, wins DESC, net_rtg DESC")
          .all<Record<string, unknown>>();

    const mapped = (res.results ?? []).map((r) => this.mapTeam(r));
    return {
      east: mapped.filter((t) => t.conference === "EAST"),
      west: mapped.filter((t) => t.conference === "WEST"),
    };
  }

  async upsertPlayer(input: UpsertPlayerInput): Promise<Player> {
    await this.ensureSeeded();
    const now = new Date().toISOString();
    let existing: Record<string, unknown> | null = null;

    if (input.nba_player_id != null) {
      existing = await this.db
        .prepare("SELECT * FROM players WHERE nba_player_id = ?")
        .bind(input.nba_player_id)
        .first<Record<string, unknown>>();
    }
    if (!existing && input.espn_player_id != null) {
      existing = await this.db
        .prepare("SELECT * FROM players WHERE espn_player_id = ?")
        .bind(input.espn_player_id)
        .first<Record<string, unknown>>();
    }
    if (!existing && input.full_name) {
      if (input.team_id) {
        existing = await this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) AND team_id = ?")
          .bind(input.full_name.trim(), input.team_id)
          .first<Record<string, unknown>>();
      }
      if (!existing) {
        existing = await this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) LIMIT 1")
          .bind(input.full_name.trim())
          .first<Record<string, unknown>>();
      }
    }

    if (existing) {
      const existingContract = safeJsonParse<Record<string, unknown>>(
        existing.contract_summary as string,
        {},
      );
      const mergedContract = {
        ...existingContract,
        ...(input.contract_summary ?? {}),
      };
      const existingSeason = safeJsonParse<Record<string, unknown>>(
        existing.season_averages as string,
        {},
      );
      const mergedSeason = {
        ...existingSeason,
        ...(input.season_averages ?? {}),
      };

      const prevNbaId = existing.nba_player_id != null ? Number(existing.nba_player_id) : null;
      const nextNbaId = input.nba_player_id ?? prevNbaId;
      const prevEspnId = existing.espn_player_id != null ? Number(existing.espn_player_id) : null;
      const nextEspnId = input.espn_player_id ?? prevEspnId;
      const prevTeamId = existing.team_id != null ? String(existing.team_id) : null;
      const nextTeamId = input.team_id ?? prevTeamId;
      const prevFullName = String(existing.full_name);
      const nextFullName = input.full_name.trim();
      const prevJersey = existing.jersey_number != null ? String(existing.jersey_number) : null;
      const nextJersey = input.jersey_number ?? prevJersey;
      const prevPosition = existing.position != null ? String(existing.position) : null;
      const nextPosition = input.position ?? prevPosition;
      const prevTwoWay = Boolean(existing.is_two_way);
      const nextTwoWay = Boolean(input.is_two_way) || prevTwoWay;

      const unchanged =
        prevNbaId === nextNbaId &&
        prevEspnId === nextEspnId &&
        prevTeamId === nextTeamId &&
        prevFullName === nextFullName &&
        prevJersey === nextJersey &&
        prevPosition === nextPosition &&
        prevTwoWay === nextTwoWay &&
        stableJsonStringify(existingContract) === stableJsonStringify(mergedContract) &&
        stableJsonStringify(existingSeason) === stableJsonStringify(mergedSeason);

      if (unchanged) {
        return this.mapPlayer(existing);
      }

      await this.db
        .prepare(
          `UPDATE players SET
            nba_player_id = COALESCE(?, nba_player_id),
            espn_player_id = COALESCE(?, espn_player_id),
            team_id = COALESCE(?, team_id),
            full_name = ?,
            jersey_number = COALESCE(?, jersey_number),
            position = COALESCE(?, position),
            is_two_way = CASE WHEN ? = 1 THEN 1 ELSE is_two_way END,
            contract_summary = ?,
            season_averages = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .bind(
          input.nba_player_id ?? null,
          input.espn_player_id ?? null,
          input.team_id ?? null,
          nextFullName,
          input.jersey_number ?? null,
          input.position ?? null,
          input.is_two_way ? 1 : 0,
          JSON.stringify(mergedContract),
          JSON.stringify(mergedSeason),
          now,
          String(existing.id),
        )
        .run();

      const updated = await this.db
        .prepare("SELECT * FROM players WHERE id = ?")
        .bind(String(existing.id))
        .first<Record<string, unknown>>();
      if (!updated) throw new Error(`Player ${String(existing.id)} disappeared after update`);
      return this.mapPlayer(updated);
    }

    const id = crypto.randomUUID();
    await this.db
      .prepare(
        `INSERT INTO players (
          id, nba_player_id, espn_player_id, team_id, full_name, jersey_number,
          position, is_two_way, contract_summary, season_averages, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.nba_player_id ?? null,
        input.espn_player_id ?? null,
        input.team_id ?? null,
        input.full_name.trim(),
        input.jersey_number ?? null,
        input.position ?? null,
        input.is_two_way ? 1 : 0,
        JSON.stringify(input.contract_summary ?? {}),
        JSON.stringify(input.season_averages ?? {}),
        now,
      )
      .run();

    const created = await this.db
      .prepare("SELECT * FROM players WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    if (!created) throw new Error(`Player ${id} missing after insert`);
    return this.mapPlayer(created);
  }

  async bulkUpdatePlayerTelemetry(patches: PlayerTelemetryPatch[]): Promise<number> {
    if (patches.length === 0) return 0;
    await this.ensureSeeded();
    const now = new Date().toISOString();

    const { results } = await this.db
      .prepare(
        "SELECT id, espn_player_id, team_id, jersey_number, position, is_two_way, contract_summary, season_averages FROM players",
      )
      .all<{
        id: string;
        espn_player_id: number | null;
        team_id: string | null;
        jersey_number: string | null;
        position: string | null;
        is_two_way: number | boolean;
        contract_summary: string;
        season_averages: string;
      }>();
    const existingMap = new Map(
      (results ?? []).map((r) => [
        String(r.id),
        {
          espn_player_id: r.espn_player_id != null ? Number(r.espn_player_id) : null,
          team_id: r.team_id != null ? String(r.team_id) : null,
          jersey_number: r.jersey_number != null ? String(r.jersey_number) : null,
          position: r.position != null ? String(r.position) : null,
          is_two_way: Boolean(r.is_two_way),
          contract_summary: safeJsonParse<Record<string, unknown>>(r.contract_summary, {}),
          season_averages: safeJsonParse<Record<string, unknown>>(r.season_averages, {}),
        },
      ]),
    );

    const stmt = this.db.prepare(
      `UPDATE players SET
        espn_player_id = COALESCE(?, espn_player_id),
        team_id = COALESCE(?, team_id),
        jersey_number = COALESCE(?, jersey_number),
        position = COALESCE(?, position),
        is_two_way = CASE WHEN ? = 1 THEN 1 ELSE is_two_way END,
        contract_summary = ?,
        season_averages = ?,
        updated_at = ?
      WHERE id = ?`,
    );

    const statements: D1PreparedStatement[] = [];
    for (const p of patches) {
      const existing = existingMap.get(p.player_id);
      if (!existing) continue;
      const mergedContract = p.contract_summary
        ? { ...existing.contract_summary, ...p.contract_summary }
        : existing.contract_summary;
      const mergedSeason = p.season_averages
        ? { ...existing.season_averages, ...p.season_averages }
        : existing.season_averages;

      const nextEspnId = p.espn_player_id ?? existing.espn_player_id;
      const nextTeamId = p.team_id ?? existing.team_id;
      const nextJersey = p.jersey_number ?? existing.jersey_number;
      const nextPosition = p.position ?? existing.position;
      const nextTwoWay = Boolean(p.is_two_way) || existing.is_two_way;

      const unchanged =
        nextEspnId === existing.espn_player_id &&
        nextTeamId === existing.team_id &&
        nextJersey === existing.jersey_number &&
        nextPosition === existing.position &&
        nextTwoWay === existing.is_two_way &&
        stableJsonStringify(existing.contract_summary) === stableJsonStringify(mergedContract) &&
        stableJsonStringify(existing.season_averages) === stableJsonStringify(mergedSeason);

      if (unchanged) continue;

      statements.push(
        stmt.bind(
          p.espn_player_id ?? null,
          p.team_id ?? null,
          p.jersey_number ?? null,
          p.position ?? null,
          p.is_two_way ? 1 : 0,
          JSON.stringify(mergedContract),
          JSON.stringify(mergedSeason),
          now,
          p.player_id,
        ),
      );
    }

    await this.batchChunked(statements);
    return statements.length;
  }

  async getPlayerById(id: string): Promise<Player | null> {
    const row = await this.db
      .prepare("SELECT * FROM players WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    return row ? this.mapPlayer(row) : null;
  }

  async getPlayerByEspnId(espnPlayerId: number): Promise<Player | null> {
    const row = await this.db
      .prepare("SELECT * FROM players WHERE espn_player_id = ?")
      .bind(espnPlayerId)
      .first<Record<string, unknown>>();
    return row ? this.mapPlayer(row) : null;
  }

  async findPlayerByName(fullName: string, teamId?: string | null): Promise<Player | null> {
    const row = teamId
      ? await this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) AND team_id = ?")
          .bind(fullName.trim(), teamId)
          .first<Record<string, unknown>>()
      : await this.db
          .prepare("SELECT * FROM players WHERE LOWER(full_name) = LOWER(?) LIMIT 1")
          .bind(fullName.trim())
          .first<Record<string, unknown>>();
    return row ? this.mapPlayer(row) : null;
  }

  async searchPlayers(query: string, limit = 20): Promise<Player[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM players WHERE LOWER(full_name) LIKE LOWER(?) LIMIT ?")
      .bind(`%${query.trim()}%`, limit)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => this.mapPlayer(r));
  }

  async getAllPlayers(): Promise<Player[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM players ORDER BY full_name ASC")
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => this.mapPlayer(r));
  }

  async upsertGame(input: UpsertGameInput): Promise<Game> {
    await this.ensureSeeded();
    const now = new Date().toISOString();
    const leadChangesOpt = input.lead_changes !== undefined ? input.lead_changes : null;
    const maxLeadOpt = input.max_lead !== undefined ? input.max_lead : null;
    const hasSparkline = input.lead_sparkline && input.lead_sparkline.length > 0 ? 1 : 0;

    await this.db
      .prepare(
        `INSERT INTO games (
          game_id, espn_event_id, season_stage, game_date, start_time_utc, arena_name,
          status, period, game_clock, shot_clock, is_clutch, away_team_id, home_team_id,
          away_score, home_score, linescore, lead_changes, max_lead, lead_sparkline,
          latest_play, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          lead_changes = COALESCE(?, games.lead_changes),
          max_lead = COALESCE(?, games.max_lead),
          lead_sparkline = CASE WHEN ? = 1 THEN excluded.lead_sparkline ELSE games.lead_sparkline END,
          latest_play = COALESCE(excluded.latest_play, games.latest_play),
          updated_at = excluded.updated_at
        WHERE
          COALESCE(excluded.espn_event_id, games.espn_event_id) IS NOT games.espn_event_id
          OR excluded.season_stage IS NOT games.season_stage
          OR excluded.game_date IS NOT games.game_date
          OR excluded.start_time_utc IS NOT games.start_time_utc
          OR COALESCE(excluded.arena_name, games.arena_name) IS NOT games.arena_name
          OR excluded.status IS NOT games.status
          OR excluded.period IS NOT games.period
          OR excluded.game_clock IS NOT games.game_clock
          OR excluded.shot_clock IS NOT games.shot_clock
          OR excluded.is_clutch IS NOT games.is_clutch
          OR excluded.away_team_id IS NOT games.away_team_id
          OR excluded.home_team_id IS NOT games.home_team_id
          OR excluded.away_score IS NOT games.away_score
          OR excluded.home_score IS NOT games.home_score
          OR excluded.linescore IS NOT games.linescore
          OR COALESCE(?, games.lead_changes) IS NOT games.lead_changes
          OR COALESCE(?, games.max_lead) IS NOT games.max_lead
          OR (CASE WHEN ? = 1 THEN excluded.lead_sparkline ELSE games.lead_sparkline END) IS NOT games.lead_sparkline
          OR COALESCE(excluded.latest_play, games.latest_play) IS NOT games.latest_play`,
      )
      .bind(
        input.game_id,
        input.espn_event_id ?? null,
        input.season_stage ?? "REGULAR",
        input.game_date,
        input.start_time_utc,
        input.arena_name ?? null,
        input.status,
        input.period,
        input.game_clock,
        input.shot_clock ?? 24,
        input.is_clutch ? 1 : 0,
        input.away_team_id,
        input.home_team_id,
        input.away_score,
        input.home_score,
        JSON.stringify(input.linescore ?? { away: [], home: [] }),
        input.lead_changes ?? 0,
        input.max_lead ?? 0,
        JSON.stringify(input.lead_sparkline ?? []),
        input.latest_play ?? null,
        now,
        leadChangesOpt,
        maxLeadOpt,
        hasSparkline,
        leadChangesOpt,
        maxLeadOpt,
        hasSparkline,
      )
      .run();

    const row = await this.db
      .prepare("SELECT * FROM games WHERE game_id = ?")
      .bind(input.game_id)
      .first<Record<string, unknown>>();
    if (!row) throw new Error(`Game ${input.game_id} missing after upsert`);
    return this.mapGame(row);
  }

  async getGames(limit = 30): Promise<GameWithTeams[]> {
    const teams = await this.getTeams();
    const teamMap = new Map(teams.map((t) => [t.id, t]));
    const recentCutoff = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10);

    let { results } = await this.db
      .prepare(
        `SELECT * FROM games
         WHERE game_date >= ?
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
      .bind(recentCutoff, limit)
      .all<Record<string, unknown>>();

    if (!results || results.length === 0) {
      ({ results } = await this.db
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
        .bind(limit)
        .all<Record<string, unknown>>());
    }

    return (results ?? [])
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
    await this.ensureSeeded();
    const row = await this.db
      .prepare("SELECT * FROM games WHERE game_id = ?")
      .bind(gameId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    const g = this.mapGame(row);
    const [away_team, home_team] = await Promise.all([
      this.getTeamById(g.away_team_id),
      this.getTeamById(g.home_team_id),
    ]);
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      WHERE
        excluded.team_id IS NOT box_scores.team_id
        OR excluded.is_starter IS NOT box_scores.is_starter
        OR excluded.on_court IS NOT box_scores.on_court
        OR excluded.dnp_reason IS NOT box_scores.dnp_reason
        OR excluded.minutes IS NOT box_scores.minutes
        OR excluded.pts IS NOT box_scores.pts
        OR excluded.reb IS NOT box_scores.reb
        OR excluded.ast IS NOT box_scores.ast
        OR excluded.stl IS NOT box_scores.stl
        OR excluded.blk IS NOT box_scores.blk
        OR excluded.tov IS NOT box_scores.tov
        OR excluded.pf IS NOT box_scores.pf
        OR excluded.fgm IS NOT box_scores.fgm
        OR excluded.fga IS NOT box_scores.fga
        OR excluded.fg3m IS NOT box_scores.fg3m
        OR excluded.fg3a IS NOT box_scores.fg3a
        OR excluded.ftm IS NOT box_scores.ftm
        OR excluded.fta IS NOT box_scores.fta
        OR excluded.plus_minus IS NOT box_scores.plus_minus
        OR excluded.ts_pct IS NOT box_scores.ts_pct
    `);
    const statements = rows.map((r) =>
      stmt.bind(
        r.game_id,
        r.player_id,
        r.team_id,
        r.is_starter ? 1 : 0,
        r.on_court ? 1 : 0,
        r.dnp_reason ?? null,
        r.minutes ?? "00:00",
        r.pts ?? 0,
        r.reb ?? 0,
        r.ast ?? 0,
        r.stl ?? 0,
        r.blk ?? 0,
        r.tov ?? 0,
        r.pf ?? 0,
        r.fgm ?? 0,
        r.fga ?? 0,
        r.fg3m ?? 0,
        r.fg3a ?? 0,
        r.ftm ?? 0,
        r.fta ?? 0,
        r.plus_minus ?? 0,
        r.ts_pct ?? 0,
        now,
      ),
    );
    await this.batchChunked(statements);
  }

  async getBoxScoresForGame(gameId: string): Promise<BoxScoreRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT b.*, p.full_name as player_name, p.jersey_number, p.position, p.is_two_way, p.espn_player_id
         FROM box_scores b
         JOIN players p ON p.id = b.player_id
         WHERE b.game_id = ?
         ORDER BY b.team_id ASC, b.is_starter DESC, b.dnp_reason IS NOT NULL ASC, b.pts DESC, p.full_name ASC`,
      )
      .bind(gameId)
      .all<Record<string, unknown>>();

    return (results ?? []).map((r) => ({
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
    const r = await this.db
      .prepare(
        `SELECT b.*, p.full_name as player_name, p.jersey_number, p.position, p.is_two_way, p.espn_player_id
         FROM box_scores b
         JOIN players p ON p.id = b.player_id
         WHERE b.player_id = ?
         ORDER BY b.updated_at DESC
         LIMIT 1`,
      )
      .bind(playerId)
      .first<Record<string, unknown>>();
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
    await this.ensureSeeded();
    if (reports.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO injury_reports (
        id, player_id, team_id, report_date, status, injury_detail, source_name, source_url, reported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(player_id, report_date, status, injury_detail) DO UPDATE SET
        team_id = excluded.team_id,
        source_name = CASE
          WHEN injury_reports.source_name = 'NBA Official PDF' THEN injury_reports.source_name
          ELSE excluded.source_name
        END,
        source_url = COALESCE(excluded.source_url, injury_reports.source_url),
        reported_at = excluded.reported_at
      WHERE
        excluded.team_id IS NOT injury_reports.team_id
        OR (CASE
              WHEN injury_reports.source_name = 'NBA Official PDF' THEN injury_reports.source_name
              ELSE excluded.source_name
            END) IS NOT injury_reports.source_name
        OR COALESCE(excluded.source_url, injury_reports.source_url) IS NOT injury_reports.source_url
    `);
    const statements = reports.map((r) =>
      stmt.bind(
        crypto.randomUUID(),
        r.player_id,
        r.team_id,
        r.report_date,
        r.status,
        r.injury_detail,
        r.source_name,
        r.source_url ?? null,
        now,
      ),
    );
    await this.batchChunked(statements);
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

    const { results } = await this.db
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
      .bind(...params)
      .all<Record<string, unknown>>();

    const byPlayer = new Map<string, InjuryReport>();
    for (const r of results ?? []) {
      const mapped = this.mapInjuryRow(r);
      const existing = byPlayer.get(mapped.player_id);
      if (!existing) {
        byPlayer.set(mapped.player_id, mapped);
      } else {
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
    const { results } = await this.db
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
      .bind(awayTeamId, homeTeamId)
      .all<Record<string, unknown>>();

    const seen = new Set<string>();
    const out: InjuryReport[] = [];
    for (const r of results ?? []) {
      const mapped = this.mapInjuryRow(r);
      if (seen.has(mapped.player_id)) continue;
      seen.add(mapped.player_id);
      out.push(mapped);
    }
    return out;
  }

  async getInjuriesForPlayer(playerId: string): Promise<InjuryReport[]> {
    const { results } = await this.db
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
      .bind(playerId)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => this.mapInjuryRow(r));
  }

  async findWireItemByHashWithinHours(
    semanticHash: string,
    hours: number,
  ): Promise<WireItem | null> {
    const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const row = await this.db
      .prepare("SELECT * FROM wire_items WHERE semantic_hash = ? AND published_at >= ?")
      .bind(semanticHash, cutoff)
      .first<Record<string, unknown>>();
    return row ? this.mapWire(row) : null;
  }

  async insertWireItem(input: InsertWireItemInput): Promise<WireItem> {
    const id = crypto.randomUUID();
    const publishedAt = input.published_at ?? new Date().toISOString();
    const sources = input.corroborating_sources?.length
      ? Array.from(new Set(input.corroborating_sources))
      : [input.primary_source];
    const count = input.corroborating_count ?? sources.length;

    await this.db
      .prepare(
        `INSERT INTO wire_items (
          id, semantic_hash, category, priority_badge, headline_vi, summary_vi,
          related_teams, related_players, primary_source, source_url, corroborating_sources,
          corroborating_count, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(semantic_hash) DO UPDATE SET
          headline_vi = excluded.headline_vi,
          summary_vi = excluded.summary_vi,
          source_url = COALESCE(excluded.source_url, wire_items.source_url)
        WHERE
          excluded.headline_vi IS NOT wire_items.headline_vi
          OR excluded.summary_vi IS NOT wire_items.summary_vi
          OR COALESCE(excluded.source_url, wire_items.source_url) IS NOT wire_items.source_url`,
      )
      .bind(
        id,
        input.semantic_hash,
        input.category,
        input.priority_badge,
        input.headline_vi,
        input.summary_vi,
        JSON.stringify(input.related_teams ?? []),
        JSON.stringify(input.related_players ?? []),
        input.primary_source,
        input.source_url ?? null,
        JSON.stringify(sources),
        count,
        publishedAt,
      )
      .run();

    const row = await this.db
      .prepare("SELECT * FROM wire_items WHERE semantic_hash = ?")
      .bind(input.semantic_hash)
      .first<Record<string, unknown>>();
    if (!row) throw new Error(`WireItem ${input.semantic_hash} missing after insert`);
    return this.mapWire(row);
  }

  async incrementWireCorroboration(
    id: string,
    source: string,
    sourceUrl?: string | null,
  ): Promise<{ item: WireItem; incremented: boolean }> {
    const row = await this.db
      .prepare("SELECT * FROM wire_items WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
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
        await this.db
          .prepare("UPDATE wire_items SET source_url = ? WHERE id = ?")
          .bind(sourceUrl, id)
          .run();
        const backfilled = await this.db
          .prepare("SELECT * FROM wire_items WHERE id = ?")
          .bind(id)
          .first<Record<string, unknown>>();
        return { item: this.mapWire(backfilled ?? row), incremented: false };
      }
      return { item: current, incremented: false };
    }

    const updatedSources = [...current.corroborating_sources, normalizedSource];
    const updatedCount = current.corroborating_count + 1;

    await this.db
      .prepare(
        `UPDATE wire_items SET
          corroborating_sources = ?,
          corroborating_count = ?,
          source_url = COALESCE(source_url, ?)
         WHERE id = ?`,
      )
      .bind(JSON.stringify(updatedSources), updatedCount, sourceUrl ?? null, id)
      .run();

    const updatedRow = await this.db
      .prepare("SELECT * FROM wire_items WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    return { item: this.mapWire(updatedRow ?? row), incremented: true };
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

    const { results } = await this.db
      .prepare(
        `SELECT * FROM wire_items ${whereSql}
         ORDER BY published_at DESC
         LIMIT ?`,
      )
      .bind(...params)
      .all<Record<string, unknown>>();

    return (results ?? []).map((r) => this.mapWire(r));
  }

  async upsertPipelineHealth(input: UpsertPipelineHealthInput): Promise<PipelineHealth> {
    await this.db
      .prepare(
        `INSERT INTO pipeline_health (
          worker_name, active_provider, consecutive_failures, last_latency_ms,
          fallback_until, last_success_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(worker_name) DO UPDATE SET
          active_provider = excluded.active_provider,
          consecutive_failures = excluded.consecutive_failures,
          last_latency_ms = excluded.last_latency_ms,
          fallback_until = excluded.fallback_until,
          last_success_at = COALESCE(excluded.last_success_at, pipeline_health.last_success_at),
          last_error = excluded.last_error`,
      )
      .bind(
        input.worker_name,
        input.active_provider,
        input.consecutive_failures ?? 0,
        input.last_latency_ms ?? 0,
        input.fallback_until ?? null,
        input.last_success_at ?? null,
        input.last_error ?? null,
      )
      .run();

    const row = await this.db
      .prepare("SELECT * FROM pipeline_health WHERE worker_name = ?")
      .bind(input.worker_name)
      .first<Record<string, unknown>>();
    if (!row) throw new Error(`PipelineHealth ${input.worker_name} missing after upsert`);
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
    const row = await this.db
      .prepare("SELECT * FROM pipeline_health WHERE worker_name = ?")
      .bind(workerName)
      .first<Record<string, unknown>>();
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
    const { results } = await this.db
      .prepare("SELECT * FROM pipeline_health ORDER BY worker_name ASC")
      .all<Record<string, unknown>>();
    return (results ?? []).map((row) => ({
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
    await this.ensureSeeded();
    const tables = [
      "teams",
      "players",
      "games",
      "box_scores",
      "injury_reports",
      "wire_items",
      "pipeline_health",
    ] as const;
    const results = await this.db.batch<{ c: number }>(
      tables.map((t) => this.db.prepare(`SELECT COUNT(*) as c FROM ${t}`)),
    );
    return {
      teams: Number(results[0]?.results?.[0]?.c ?? 0),
      players: Number(results[1]?.results?.[0]?.c ?? 0),
      games: Number(results[2]?.results?.[0]?.c ?? 0),
      box_scores: Number(results[3]?.results?.[0]?.c ?? 0),
      injury_reports: Number(results[4]?.results?.[0]?.c ?? 0),
      wire_items: Number(results[5]?.results?.[0]?.c ?? 0),
      pipeline_health: Number(results[6]?.results?.[0]?.c ?? 0),
    };
  }

  async upsertFantasyRoundGames(games: Omit<FantasyRoundGame, "updated_at">[]): Promise<void> {
    if (games.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO fantasy_round_games (
        round_number, game_id, espn_event_id, game_date, start_time_utc, status,
        away_team_id, home_team_id, away_score, home_score, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(round_number, game_id) DO UPDATE SET
        status = excluded.status,
        away_score = excluded.away_score,
        home_score = excluded.home_score,
        updated_at = excluded.updated_at
      WHERE
        excluded.status IS NOT fantasy_round_games.status
        OR excluded.away_score IS NOT fantasy_round_games.away_score
        OR excluded.home_score IS NOT fantasy_round_games.home_score
    `);
    const statements = games.map((g) =>
      stmt.bind(
        g.round_number,
        g.game_id,
        g.espn_event_id,
        g.game_date,
        g.start_time_utc,
        g.status,
        g.away_team_id,
        g.home_team_id,
        g.away_score ?? 0,
        g.home_score ?? 0,
        now,
      ),
    );
    await this.batchChunked(statements);
  }

  async getFantasyRoundGames(roundNumber: number): Promise<FantasyRoundGame[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM fantasy_round_games
         WHERE round_number = ?
         ORDER BY game_date ASC, start_time_utc ASC`,
      )
      .bind(roundNumber)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => ({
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      WHERE
        COALESCE(excluded.player_id, fantasy_round_logs.player_id) IS NOT fantasy_round_logs.player_id
        OR excluded.player_name IS NOT fantasy_round_logs.player_name
        OR excluded.team_id IS NOT fantasy_round_logs.team_id
        OR COALESCE(excluded.position, fantasy_round_logs.position) IS NOT fantasy_round_logs.position
        OR excluded.is_starter IS NOT fantasy_round_logs.is_starter
        OR excluded.minutes IS NOT fantasy_round_logs.minutes
        OR excluded.pts IS NOT fantasy_round_logs.pts
        OR excluded.reb IS NOT fantasy_round_logs.reb
        OR excluded.ast IS NOT fantasy_round_logs.ast
        OR excluded.stl IS NOT fantasy_round_logs.stl
        OR excluded.blk IS NOT fantasy_round_logs.blk
        OR excluded.tov IS NOT fantasy_round_logs.tov
        OR excluded.fgm IS NOT fantasy_round_logs.fgm
        OR excluded.fga IS NOT fantasy_round_logs.fga
        OR excluded.fg3m IS NOT fantasy_round_logs.fg3m
        OR excluded.fg3a IS NOT fantasy_round_logs.fg3a
        OR excluded.ftm IS NOT fantasy_round_logs.ftm
        OR excluded.fta IS NOT fantasy_round_logs.fta
        OR excluded.plus_minus IS NOT fantasy_round_logs.plus_minus
        OR excluded.dd IS NOT fantasy_round_logs.dd
        OR excluded.td IS NOT fantasy_round_logs.td
        OR excluded.fpts_yahoo IS NOT fantasy_round_logs.fpts_yahoo
        OR excluded.fpts_espn IS NOT fantasy_round_logs.fpts_espn
        OR excluded.fpts_sleeper IS NOT fantasy_round_logs.fpts_sleeper
    `);
    const statements = logs.map((l) =>
      stmt.bind(
        l.round_number,
        l.game_id,
        l.game_date,
        l.player_key,
        l.player_id ?? null,
        l.player_name,
        l.team_id,
        l.opponent_id,
        l.position ?? null,
        l.is_starter ? 1 : 0,
        l.minutes ?? "00:00",
        l.pts ?? 0,
        l.reb ?? 0,
        l.ast ?? 0,
        l.stl ?? 0,
        l.blk ?? 0,
        l.tov ?? 0,
        l.fgm ?? 0,
        l.fga ?? 0,
        l.fg3m ?? 0,
        l.fg3a ?? 0,
        l.ftm ?? 0,
        l.fta ?? 0,
        l.plus_minus ?? 0,
        l.dd ?? 0,
        l.td ?? 0,
        l.fpts_yahoo ?? 0,
        l.fpts_espn ?? 0,
        l.fpts_sleeper ?? 0,
        now,
      ),
    );
    await this.batchChunked(statements);
  }

  async getFantasyRoundLogs(roundNumber: number): Promise<FantasyGameLog[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM fantasy_round_logs
         WHERE round_number = ?
         ORDER BY game_date ASC, pts DESC`,
      )
      .bind(roundNumber)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => ({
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
    const { results } = await this.db
      .prepare(
        `SELECT g.game_id as game_id
         FROM fantasy_round_games g
         WHERE g.round_number = ? AND g.status = 'FINAL'
           AND EXISTS (
             SELECT 1 FROM fantasy_round_logs l
             WHERE l.round_number = g.round_number AND l.game_id = g.game_id
           )`,
      )
      .bind(roundNumber)
      .all<{ game_id: string }>();
    return (results ?? []).map((r) => String(r.game_id));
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      WHERE
        COALESCE(excluded.player_id, fantasy_season_stats.player_id) IS NOT fantasy_season_stats.player_id
        OR COALESCE(excluded.espn_player_id, fantasy_season_stats.espn_player_id) IS NOT fantasy_season_stats.espn_player_id
        OR excluded.player_name IS NOT fantasy_season_stats.player_name
        OR excluded.team_id IS NOT fantasy_season_stats.team_id
        OR COALESCE(excluded.position, fantasy_season_stats.position) IS NOT fantasy_season_stats.position
        OR excluded.gp IS NOT fantasy_season_stats.gp
        OR excluded.total_min IS NOT fantasy_season_stats.total_min
        OR excluded.avg_min IS NOT fantasy_season_stats.avg_min
        OR excluded.pts IS NOT fantasy_season_stats.pts
        OR excluded.reb IS NOT fantasy_season_stats.reb
        OR excluded.ast IS NOT fantasy_season_stats.ast
        OR excluded.stl IS NOT fantasy_season_stats.stl
        OR excluded.blk IS NOT fantasy_season_stats.blk
        OR excluded.tov IS NOT fantasy_season_stats.tov
        OR excluded.fgm IS NOT fantasy_season_stats.fgm
        OR excluded.fga IS NOT fantasy_season_stats.fga
        OR excluded.fg3m IS NOT fantasy_season_stats.fg3m
        OR excluded.fg3a IS NOT fantasy_season_stats.fg3a
        OR excluded.ftm IS NOT fantasy_season_stats.ftm
        OR excluded.fta IS NOT fantasy_season_stats.fta
        OR excluded.dd IS NOT fantasy_season_stats.dd
        OR excluded.td IS NOT fantasy_season_stats.td
        OR excluded.fpts_yahoo IS NOT fantasy_season_stats.fpts_yahoo
        OR excluded.fpts_espn IS NOT fantasy_season_stats.fpts_espn
        OR excluded.fpts_sleeper IS NOT fantasy_season_stats.fpts_sleeper
    `);
    const statements = rows.map((r) =>
      stmt.bind(
        r.season,
        r.player_key,
        r.player_id ?? null,
        r.espn_player_id ?? null,
        r.player_name,
        r.team_id,
        r.position ?? null,
        r.gp ?? 0,
        r.total_min ?? 0,
        r.avg_min ?? 0,
        r.pts ?? 0,
        r.reb ?? 0,
        r.ast ?? 0,
        r.stl ?? 0,
        r.blk ?? 0,
        r.tov ?? 0,
        r.fgm ?? 0,
        r.fga ?? 0,
        r.fg3m ?? 0,
        r.fg3a ?? 0,
        r.ftm ?? 0,
        r.fta ?? 0,
        r.dd ?? 0,
        r.td ?? 0,
        r.fpts_yahoo ?? 0,
        r.fpts_espn ?? 0,
        r.fpts_sleeper ?? 0,
        now,
      ),
    );
    await this.batchChunked(statements);
  }

  async getFantasySeasonStats(season: string): Promise<FantasySeasonStatRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM fantasy_season_stats
         WHERE season = ?
         ORDER BY fpts_yahoo DESC, pts DESC`,
      )
      .bind(season)
      .all<Record<string, unknown>>();
    return (results ?? []).map((r) => ({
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
    try {
      const row = await this.db
        .prepare("SELECT value FROM scheduler_state WHERE key = ?")
        .bind(key)
        .first<{ value: string }>();
      if (!row?.value) return null;
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  async setSyncState<T>(key: string, value: T): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO scheduler_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at
         WHERE excluded.value IS NOT scheduler_state.value`,
      )
      .bind(key, JSON.stringify(value), now)
      .run();
  }
}
