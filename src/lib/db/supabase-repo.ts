import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NBA_TEAMS } from "@/lib/data/nba-teams";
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

const memorySyncStateFallback = new Map<string, string>();

export class SupabaseRepository implements CourtWireRepository {
  public readonly adapterName = "supabase" as const;
  private client: SupabaseClient;
  private seeded = false;

  constructor(url: string, serviceKey: string) {
    this.client = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  private async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    await this.client.from("teams").upsert(NBA_TEAMS, { onConflict: "id", ignoreDuplicates: true });
    this.seeded = true;
  }

  async upsertTeams(teams: UpsertTeamInput[]): Promise<void> {
    await this.ensureSeeded();
    if (teams.length === 0) return;
    const now = new Date().toISOString();
    for (const t of teams) {
      await this.client
        .from("teams")
        .update({
          ...(t.wins !== undefined ? { wins: t.wins } : {}),
          ...(t.losses !== undefined ? { losses: t.losses } : {}),
          ...(t.win_pct !== undefined ? { win_pct: t.win_pct } : {}),
          ...(t.games_back !== undefined ? { games_back: t.games_back } : {}),
          ...(t.ortg !== undefined ? { ortg: t.ortg } : {}),
          ...(t.drtg !== undefined ? { drtg: t.drtg } : {}),
          ...(t.last_10 !== undefined ? { last_10: t.last_10 } : {}),
          ...(t.streak !== undefined ? { streak: t.streak } : {}),
          updated_at: now,
        })
        .eq("id", t.id);
    }
  }

  async getTeams(): Promise<Team[]> {
    await this.ensureSeeded();
    const { data, error } = await this.client.from("teams").select("*").order("id");
    if (error) throw error;
    return (data ?? []) as Team[];
  }

  async getTeamById(id: string): Promise<Team | null> {
    const { data } = await this.client.from("teams").select("*").eq("id", id).maybeSingle();
    return (data as Team) ?? null;
  }

  async getStandings(conference?: Conference): Promise<{ east: Team[]; west: Team[] }> {
    await this.ensureSeeded();
    let q = this.client
      .from("teams")
      .select("*")
      .order("win_pct", { ascending: false })
      .order("wins", { ascending: false });
    if (conference) q = q.eq("conference", conference);
    const { data, error } = await q;
    if (error) throw error;
    const teams = (data ?? []) as Team[];
    return {
      east: teams.filter((t) => t.conference === "EAST"),
      west: teams.filter((t) => t.conference === "WEST"),
    };
  }

  async upsertPlayer(input: UpsertPlayerInput): Promise<Player> {
    const now = new Date().toISOString();
    let existing: Player | null = null;
    if (input.nba_player_id != null) {
      const { data } = await this.client
        .from("players")
        .select("*")
        .eq("nba_player_id", input.nba_player_id)
        .maybeSingle();
      existing = (data as Player) ?? null;
    }
    if (!existing && input.espn_player_id != null) {
      const { data } = await this.client
        .from("players")
        .select("*")
        .eq("espn_player_id", input.espn_player_id)
        .maybeSingle();
      existing = (data as Player) ?? null;
    }
    if (!existing) {
      const { data } = await this.client
        .from("players")
        .select("*")
        .ilike("full_name", input.full_name.trim())
        .limit(1)
        .maybeSingle();
      existing = (data as Player) ?? null;
    }

    if (existing) {
      const { data, error } = await this.client
        .from("players")
        .update({
          nba_player_id: input.nba_player_id ?? existing.nba_player_id,
          espn_player_id: input.espn_player_id ?? existing.espn_player_id,
          team_id: input.team_id ?? existing.team_id,
          full_name: input.full_name.trim(),
          jersey_number: input.jersey_number ?? existing.jersey_number,
          position: input.position ?? existing.position,
          is_two_way: input.is_two_way || existing.is_two_way,
          contract_summary: { ...existing.contract_summary, ...(input.contract_summary ?? {}) },
          season_averages: { ...existing.season_averages, ...(input.season_averages ?? {}) },
          updated_at: now,
        })
        .eq("id", existing.id)
        .select()
        .single();
      if (error) throw error;
      return data as Player;
    }

    const { data, error } = await this.client
      .from("players")
      .insert({
        nba_player_id: input.nba_player_id ?? null,
        espn_player_id: input.espn_player_id ?? null,
        team_id: input.team_id ?? null,
        full_name: input.full_name.trim(),
        jersey_number: input.jersey_number ?? null,
        position: input.position ?? null,
        is_two_way: Boolean(input.is_two_way),
        contract_summary: input.contract_summary ?? {},
        season_averages: input.season_averages ?? {},
        updated_at: now,
      })
      .select()
      .single();
    if (error) throw error;
    return data as Player;
  }

  async bulkUpdatePlayerTelemetry(patches: PlayerTelemetryPatch[]): Promise<number> {
    if (patches.length === 0) return 0;
    const now = new Date().toISOString();
    const ids = patches.map((p) => p.player_id);
    const { data: existingRows } = await this.client
      .from("players")
      .select("id, espn_player_id, team_id, jersey_number, position, is_two_way, contract_summary, season_averages")
      .in("id", ids);
    const existingMap = new Map(
      ((existingRows ?? []) as Player[]).map((r) => [r.id, r]),
    );

    let updated = 0;
    const chunkSize = 20;
    for (let i = 0; i < patches.length; i += chunkSize) {
      const chunk = patches.slice(i, i + chunkSize);
      await Promise.all(
        chunk.map(async (p) => {
          const ex = existingMap.get(p.player_id);
          if (!ex) return;
          const { error } = await this.client
            .from("players")
            .update({
              espn_player_id: p.espn_player_id ?? ex.espn_player_id,
              team_id: p.team_id ?? ex.team_id,
              jersey_number: p.jersey_number ?? ex.jersey_number,
              position: p.position ?? ex.position,
              is_two_way: Boolean(p.is_two_way || ex.is_two_way),
              contract_summary: p.contract_summary
                ? { ...ex.contract_summary, ...p.contract_summary }
                : ex.contract_summary,
              season_averages: p.season_averages
                ? { ...ex.season_averages, ...p.season_averages }
                : ex.season_averages,
              updated_at: now,
            })
            .eq("id", p.player_id);
          if (!error) updated += 1;
        }),
      );
    }
    return updated;
  }

  async getPlayerById(id: string): Promise<Player | null> {
    const { data } = await this.client.from("players").select("*").eq("id", id).maybeSingle();
    return (data as Player) ?? null;
  }

  async getPlayerByEspnId(espnPlayerId: number): Promise<Player | null> {
    const { data } = await this.client
      .from("players")
      .select("*")
      .eq("espn_player_id", espnPlayerId)
      .maybeSingle();
    return (data as Player) ?? null;
  }

  async findPlayerByName(fullName: string, teamId?: string | null): Promise<Player | null> {
    let q = this.client.from("players").select("*").ilike("full_name", fullName.trim());
    if (teamId) q = q.eq("team_id", teamId);
    const { data } = await q.limit(1).maybeSingle();
    return (data as Player) ?? null;
  }

  async searchPlayers(query: string, limit = 20): Promise<Player[]> {
    const { data } = await this.client
      .from("players")
      .select("*")
      .ilike("full_name", `%${query.trim()}%`)
      .limit(limit);
    return (data ?? []) as Player[];
  }

  async getAllPlayers(): Promise<Player[]> {
    const { data } = await this.client.from("players").select("*").order("full_name");
    return (data ?? []) as Player[];
  }

  async upsertGame(input: UpsertGameInput): Promise<Game> {
    await this.ensureSeeded();
    const { data, error } = await this.client
      .from("games")
      .upsert(
        {
          ...input,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "game_id" },
      )
      .select()
      .single();
    if (error) throw error;
    return data as Game;
  }

  async getGames(limit = 30): Promise<GameWithTeams[]> {
    const teams = await this.getTeams();
    const teamMap = new Map(teams.map((t) => [t.id, t]));
    const { data, error } = await this.client
      .from("games")
      .select("*")
      .order("game_date", { ascending: false })
      .order("start_time_utc", { ascending: true })
      .limit(limit);
    if (error) throw error;
    return ((data ?? []) as Game[])
      .map((g) => {
        const away_team = teamMap.get(g.away_team_id);
        const home_team = teamMap.get(g.home_team_id);
        return away_team && home_team ? { ...g, away_team, home_team } : null;
      })
      .filter((x): x is GameWithTeams => x !== null);
  }

  async getGameById(gameId: string): Promise<GameWithTeams | null> {
    const { data } = await this.client.from("games").select("*").eq("game_id", gameId).maybeSingle();
    if (!data) return null;
    const g = data as Game;
    const away_team = await this.getTeamById(g.away_team_id);
    const home_team = await this.getTeamById(g.home_team_id);
    if (!away_team || !home_team) return null;
    return { ...g, away_team, home_team };
  }

  async upsertBoxScores(rows: UpsertBoxScoreInput[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const payload = rows.map((r) => ({ ...r, updated_at: now }));
    const { error } = await this.client
      .from("box_scores")
      .upsert(payload, { onConflict: "game_id,player_id" });
    if (error) throw error;
  }

  async getBoxScoresForGame(gameId: string): Promise<BoxScoreRow[]> {
    const { data, error } = await this.client
      .from("box_scores")
      .select("*, players(full_name, jersey_number, position, is_two_way, espn_player_id)")
      .eq("game_id", gameId)
      .order("is_starter", { ascending: false })
      .order("pts", { ascending: false });
    if (error) throw error;
    return ((data ?? []) as Array<Record<string, unknown>>).map((r) => {
      const p = (r.players as Record<string, unknown> | null) ?? {};
      return {
        ...(r as unknown as BoxScoreRow),
        player_name: String(p.full_name ?? "Unknown"),
        jersey_number: p.jersey_number != null ? String(p.jersey_number) : null,
        position: p.position != null ? String(p.position) : null,
        is_two_way: Boolean(p.is_two_way),
        espn_player_id: p.espn_player_id != null ? Number(p.espn_player_id) : null,
      };
    });
  }

  async getRecentBoxScoreForPlayer(playerId: string): Promise<BoxScoreRow | null> {
    const { data } = await this.client
      .from("box_scores")
      .select("*")
      .eq("player_id", playerId)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as BoxScoreRow) ?? null;
  }

  async upsertInjuryReports(reports: UpsertInjuryInput[]): Promise<void> {
    if (reports.length === 0) return;
    const now = new Date().toISOString();
    const payload = reports.map((r) => ({ ...r, source_url: r.source_url ?? null, reported_at: now }));
    const { error } = await this.client
      .from("injury_reports")
      .upsert(payload, { onConflict: "player_id,report_date,status,injury_detail" });
    if (error) throw error;
  }

  async getInjuries(filters?: {
    teamId?: string;
    status?: InjuryStatus | "ALL";
    source?: string;
    query?: string;
    limit?: number;
  }): Promise<InjuryReport[]> {
    let q = this.client
      .from("injury_reports")
      .select("*, players(full_name, jersey_number, position), teams(full_name, primary_color)")
      .order("report_date", { ascending: false })
      .limit(filters?.limit ?? 300);

    if (filters?.teamId && filters.teamId !== "ALL") q = q.eq("team_id", filters.teamId);
    if (filters?.status && filters.status !== "ALL") q = q.eq("status", filters.status);
    if (filters?.source && filters.source !== "ALL") q = q.eq("source_name", filters.source);

    const { data, error } = await q;
    if (error) throw error;
    const mapped = ((data ?? []) as Array<Record<string, unknown>>).map((r) => {
      const p = (r.players as Record<string, unknown> | null) ?? {};
      const t = (r.teams as Record<string, unknown> | null) ?? {};
      return {
        ...(r as unknown as InjuryReport),
        source_url: r.source_url != null ? String(r.source_url) : null,
        player_name: String(p.full_name ?? "Unknown"),
        jersey_number: p.jersey_number != null ? String(p.jersey_number) : null,
        position: p.position != null ? String(p.position) : null,
        team_full_name: t.full_name ? String(t.full_name) : undefined,
        team_color: t.primary_color ? String(t.primary_color) : undefined,
      };
    });
    if (filters?.query?.trim()) {
      const s = filters.query.trim().toLowerCase();
      return mapped.filter(
        (m) =>
          (m.player_name ?? "").toLowerCase().includes(s) ||
          m.injury_detail.toLowerCase().includes(s) ||
          (m.team_full_name ?? "").toLowerCase().includes(s),
      );
    }
    return mapped;
  }

  async getInjuriesForMatchup(awayTeamId: string, homeTeamId: string): Promise<InjuryReport[]> {
    const all = await this.getInjuries({ limit: 300 });
    return all.filter((i) => i.team_id === awayTeamId || i.team_id === homeTeamId);
  }

  async getInjuriesForPlayer(playerId: string): Promise<InjuryReport[]> {
    const { data } = await this.client
      .from("injury_reports")
      .select("*")
      .eq("player_id", playerId)
      .order("report_date", { ascending: false })
      .limit(5);
    return (data ?? []) as InjuryReport[];
  }

  async findWireItemByHashWithinHours(
    semanticHash: string,
    hours: number,
  ): Promise<WireItem | null> {
    const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const { data } = await this.client
      .from("wire_items")
      .select("*")
      .eq("semantic_hash", semanticHash)
      .gte("published_at", cutoff)
      .maybeSingle();
    return (data as WireItem) ?? null;
  }

  async insertWireItem(input: InsertWireItemInput): Promise<WireItem> {
    const sources = input.corroborating_sources?.length
      ? Array.from(new Set(input.corroborating_sources))
      : [input.primary_source];
    const { data, error } = await this.client
      .from("wire_items")
      .upsert(
        {
          semantic_hash: input.semantic_hash,
          category: input.category,
          priority_badge: input.priority_badge,
          headline_vi: input.headline_vi,
          summary_vi: input.summary_vi,
          related_teams: input.related_teams ?? [],
          related_players: input.related_players ?? [],
          primary_source: input.primary_source,
          source_url: input.source_url ?? null,
          corroborating_sources: sources,
          corroborating_count: input.corroborating_count ?? sources.length,
          published_at: input.published_at ?? new Date().toISOString(),
        },
        { onConflict: "semantic_hash" },
      )
      .select()
      .single();
    if (error) throw error;
    return data as WireItem;
  }

  async incrementWireCorroboration(
    id: string,
    source: string,
    sourceUrl?: string | null,
  ): Promise<{ item: WireItem; incremented: boolean }> {
    const { data: current } = await this.client
      .from("wire_items")
      .select("*")
      .eq("id", id)
      .single();
    const item = current as WireItem;
    const normalized = source.trim();
    if (item.corroborating_sources.some((s) => s.toLowerCase() === normalized.toLowerCase())) {
      if (!item.source_url && sourceUrl) {
        const { data: backfilled } = await this.client
          .from("wire_items")
          .update({ source_url: sourceUrl })
          .eq("id", id)
          .select()
          .single();
        return { item: (backfilled as WireItem) ?? item, incremented: false };
      }
      return { item, incremented: false };
    }
    const { data: updated, error } = await this.client
      .from("wire_items")
      .update({
        corroborating_sources: [...item.corroborating_sources, normalized],
        corroborating_count: item.corroborating_count + 1,
        ...(item.source_url ? {} : { source_url: sourceUrl ?? null }),
      })
      .eq("id", id)
      .select()
      .single();
    if (error) throw error;
    return { item: updated as WireItem, incremented: true };
  }

  async getWireItems(filters?: {
    category?: WireCategory | "ALL";
    query?: string;
    limit?: number;
  }): Promise<WireItem[]> {
    let q = this.client
      .from("wire_items")
      .select("*")
      .order("published_at", { ascending: false })
      .limit(filters?.limit ?? 60);
    if (filters?.category && filters.category !== "ALL") {
      q = q.eq("category", filters.category);
    }
    const { data, error } = await q;
    if (error) throw error;
    const rows = (data ?? []) as WireItem[];
    if (filters?.query?.trim()) {
      const s = filters.query.trim().toLowerCase();
      return rows.filter(
        (w) =>
          w.headline_vi.toLowerCase().includes(s) ||
          w.summary_vi.toLowerCase().includes(s) ||
          w.related_teams.some((t) => t.toLowerCase().includes(s)) ||
          w.primary_source.toLowerCase().includes(s),
      );
    }
    return rows;
  }

  async upsertPipelineHealth(input: UpsertPipelineHealthInput): Promise<PipelineHealth> {
    const { data, error } = await this.client
      .from("pipeline_health")
      .upsert(input, { onConflict: "worker_name" })
      .select()
      .single();
    if (error) throw error;
    return data as PipelineHealth;
  }

  async getPipelineHealth(workerName: string): Promise<PipelineHealth | null> {
    const { data } = await this.client
      .from("pipeline_health")
      .select("*")
      .eq("worker_name", workerName)
      .maybeSingle();
    return (data as PipelineHealth) ?? null;
  }

  async getAllPipelineHealth(): Promise<PipelineHealth[]> {
    const { data } = await this.client
      .from("pipeline_health")
      .select("*")
      .order("worker_name", { ascending: true });
    return (data ?? []) as PipelineHealth[];
  }

  async upsertFantasyRoundGames(games: Omit<FantasyRoundGame, "updated_at">[]): Promise<void> {
    if (games.length === 0) return;
    const now = new Date().toISOString();
    const payload = games.map((g) => ({ ...g, updated_at: now }));
    const { error } = await this.client
      .from("fantasy_round_games")
      .upsert(payload, { onConflict: "round_number,game_id" });
    if (error) throw error;
  }

  async getFantasyRoundGames(roundNumber: number): Promise<FantasyRoundGame[]> {
    const { data, error } = await this.client
      .from("fantasy_round_games")
      .select("*")
      .eq("round_number", roundNumber)
      .order("game_date", { ascending: true });
    if (error) throw error;
    return (data ?? []) as FantasyRoundGame[];
  }

  async upsertFantasyRoundLogs(logs: Omit<FantasyGameLog, "updated_at">[]): Promise<void> {
    if (logs.length === 0) return;
    const now = new Date().toISOString();
    const payload = logs.map((l) => ({ ...l, updated_at: now }));
    const { error } = await this.client
      .from("fantasy_round_logs")
      .upsert(payload, { onConflict: "round_number,game_id,player_key" });
    if (error) throw error;
  }

  async getFantasyRoundLogs(roundNumber: number): Promise<FantasyGameLog[]> {
    const { data, error } = await this.client
      .from("fantasy_round_logs")
      .select("*")
      .eq("round_number", roundNumber)
      .order("game_date", { ascending: true })
      .limit(2000);
    if (error) throw error;
    return (data ?? []) as FantasyGameLog[];
  }

  async getCachedFantasyFinalGameIds(roundNumber: number): Promise<string[]> {
    const games = await this.getFantasyRoundGames(roundNumber);
    const finalIds = new Set(games.filter((g) => g.status === "FINAL").map((g) => g.game_id));
    const logs = await this.getFantasyRoundLogs(roundNumber);
    const seen = new Set<string>();
    for (const l of logs) {
      if (finalIds.has(l.game_id)) seen.add(l.game_id);
    }
    return Array.from(seen);
  }

  async upsertFantasySeasonStats(rows: Omit<FantasySeasonStatRow, "updated_at">[]): Promise<void> {
    if (rows.length === 0) return;
    const now = new Date().toISOString();
    const payload = rows.map((r) => ({ ...r, updated_at: now }));
    const { error } = await this.client
      .from("fantasy_season_stats")
      .upsert(payload, { onConflict: "season,player_key" });
    if (error) throw error;
  }

  async getFantasySeasonStats(season: string): Promise<FantasySeasonStatRow[]> {
    const { data, error } = await this.client
      .from("fantasy_season_stats")
      .select("*")
      .eq("season", season)
      .limit(1000);
    if (error) throw error;
    return (data ?? []) as FantasySeasonStatRow[];
  }

  async getSyncState<T>(key: string): Promise<T | null> {
    try {
      const { data, error } = await this.client
        .from("scheduler_state")
        .select("value")
        .eq("key", key)
        .maybeSingle();
      if (error || !data) {
        const mem = memorySyncStateFallback.get(key);
        return mem ? (JSON.parse(mem) as T) : null;
      }
      return data.value as T;
    } catch {
      const mem = memorySyncStateFallback.get(key);
      return mem ? (JSON.parse(mem) as T) : null;
    }
  }

  async setSyncState<T>(key: string, value: T): Promise<void> {
    const serialized = JSON.stringify(value);
    memorySyncStateFallback.set(key, serialized);
    try {
      await this.client.from("scheduler_state").upsert(
        {
          key,
          value,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" },
      );
    } catch {
      // Fallback already persisted in memorySyncStateFallback
    }
  }

  async getDbStats(): Promise<DbStats> {
    const count = async (table: string): Promise<number> => {
      const { count: c } = await this.client
        .from(table)
        .select("*", { count: "exact", head: true });
      return c ?? 0;
    };
    return {
      teams: await count("teams"),
      players: await count("players"),
      games: await count("games"),
      box_scores: await count("box_scores"),
      injury_reports: await count("injury_reports"),
      wire_items: await count("wire_items"),
      pipeline_health: await count("pipeline_health"),
    };
  }
}
