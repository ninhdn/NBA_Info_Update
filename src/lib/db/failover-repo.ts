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

const FAILOVER_COOLDOWN_MS = 60_000;

const globalForFailover = globalThis as unknown as {
  __courtWireFailoverCooldowns?: Map<string, number>;
};

function getCooldownMap(): Map<string, number> {
  if (!globalForFailover.__courtWireFailoverCooldowns) {
    globalForFailover.__courtWireFailoverCooldowns = new Map();
  }
  return globalForFailover.__courtWireFailoverCooldowns;
}

/**
 * Active-failover repository wrapper that routes operations to `primary`
 * and transparently falls back to `fallback` for a short cooldown on errors.
 */
export class FailoverRepository implements CourtWireRepository {
  private primary: CourtWireRepository;
  private fallback: CourtWireRepository;
  private cooldownKey: string;

  constructor(primary: CourtWireRepository, fallback: CourtWireRepository) {
    this.primary = primary;
    this.fallback = fallback;
    this.cooldownKey = `${primary.adapterName}->${fallback.adapterName}`;
  }

  private isFallbackActive(): boolean {
    const until = getCooldownMap().get(this.cooldownKey) ?? 0;
    return Date.now() < until;
  }

  get adapterName(): CourtWireRepository["adapterName"] {
    return this.isFallbackActive() ? this.fallback.adapterName : this.primary.adapterName;
  }

  private async exec<T>(
    method: string,
    op: (repo: CourtWireRepository) => Promise<T>,
  ): Promise<T> {
    if (this.isFallbackActive()) {
      return op(this.fallback);
    }

    try {
      return await op(this.primary);
    } catch (err) {
      getCooldownMap().set(this.cooldownKey, Date.now() + FAILOVER_COOLDOWN_MS);
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "db_failover",
          primary: this.primary.adapterName,
          fallback: this.fallback.adapterName,
          method,
          cooldownMs: FAILOVER_COOLDOWN_MS,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return op(this.fallback);
    }
  }

  upsertTeams(teams: UpsertTeamInput[]): Promise<void> {
    return this.exec("upsertTeams", (r) => r.upsertTeams(teams));
  }

  getTeams(): Promise<Team[]> {
    return this.exec("getTeams", (r) => r.getTeams());
  }

  getTeamById(id: string): Promise<Team | null> {
    return this.exec("getTeamById", (r) => r.getTeamById(id));
  }

  getStandings(conference?: Conference): Promise<{ east: Team[]; west: Team[] }> {
    return this.exec("getStandings", (r) => r.getStandings(conference));
  }

  upsertPlayer(player: UpsertPlayerInput): Promise<Player> {
    return this.exec("upsertPlayer", (r) => r.upsertPlayer(player));
  }

  bulkUpdatePlayerTelemetry(patches: PlayerTelemetryPatch[]): Promise<number> {
    return this.exec("bulkUpdatePlayerTelemetry", (r) => r.bulkUpdatePlayerTelemetry(patches));
  }

  getPlayerById(id: string): Promise<Player | null> {
    return this.exec("getPlayerById", (r) => r.getPlayerById(id));
  }

  getPlayerByEspnId(espnPlayerId: number): Promise<Player | null> {
    return this.exec("getPlayerByEspnId", (r) => r.getPlayerByEspnId(espnPlayerId));
  }

  findPlayerByName(fullName: string, teamId?: string | null): Promise<Player | null> {
    return this.exec("findPlayerByName", (r) => r.findPlayerByName(fullName, teamId));
  }

  searchPlayers(query: string, limit?: number): Promise<Player[]> {
    return this.exec("searchPlayers", (r) => r.searchPlayers(query, limit));
  }

  getAllPlayers(): Promise<Player[]> {
    return this.exec("getAllPlayers", (r) => r.getAllPlayers());
  }

  upsertGame(game: UpsertGameInput): Promise<Game> {
    return this.exec("upsertGame", (r) => r.upsertGame(game));
  }

  getGames(limit?: number): Promise<GameWithTeams[]> {
    return this.exec("getGames", (r) => r.getGames(limit));
  }

  getGameById(gameId: string): Promise<GameWithTeams | null> {
    return this.exec("getGameById", (r) => r.getGameById(gameId));
  }

  upsertBoxScores(rows: UpsertBoxScoreInput[]): Promise<void> {
    return this.exec("upsertBoxScores", (r) => r.upsertBoxScores(rows));
  }

  getBoxScoresForGame(gameId: string): Promise<BoxScoreRow[]> {
    return this.exec("getBoxScoresForGame", (r) => r.getBoxScoresForGame(gameId));
  }

  getRecentBoxScoreForPlayer(playerId: string): Promise<BoxScoreRow | null> {
    return this.exec("getRecentBoxScoreForPlayer", (r) => r.getRecentBoxScoreForPlayer(playerId));
  }

  upsertInjuryReports(reports: UpsertInjuryInput[]): Promise<void> {
    return this.exec("upsertInjuryReports", (r) => r.upsertInjuryReports(reports));
  }

  getInjuries(filters?: {
    teamId?: string;
    status?: InjuryStatus | "ALL";
    source?: string;
    query?: string;
    limit?: number;
  }): Promise<InjuryReport[]> {
    return this.exec("getInjuries", (r) => r.getInjuries(filters));
  }

  getInjuriesForMatchup(awayTeamId: string, homeTeamId: string): Promise<InjuryReport[]> {
    return this.exec("getInjuriesForMatchup", (r) =>
      r.getInjuriesForMatchup(awayTeamId, homeTeamId),
    );
  }

  getInjuriesForPlayer(playerId: string): Promise<InjuryReport[]> {
    return this.exec("getInjuriesForPlayer", (r) => r.getInjuriesForPlayer(playerId));
  }

  findWireItemByHashWithinHours(semanticHash: string, hours: number): Promise<WireItem | null> {
    return this.exec("findWireItemByHashWithinHours", (r) =>
      r.findWireItemByHashWithinHours(semanticHash, hours),
    );
  }

  insertWireItem(item: InsertWireItemInput): Promise<WireItem> {
    return this.exec("insertWireItem", (r) => r.insertWireItem(item));
  }

  incrementWireCorroboration(
    id: string,
    source: string,
    sourceUrl?: string | null,
  ): Promise<{ item: WireItem; incremented: boolean }> {
    return this.exec("incrementWireCorroboration", (r) =>
      r.incrementWireCorroboration(id, source, sourceUrl),
    );
  }

  getWireItems(filters?: {
    category?: WireCategory | "ALL";
    query?: string;
    limit?: number;
  }): Promise<WireItem[]> {
    return this.exec("getWireItems", (r) => r.getWireItems(filters));
  }

  upsertFantasyRoundGames(games: Omit<FantasyRoundGame, "updated_at">[]): Promise<void> {
    return this.exec("upsertFantasyRoundGames", (r) => r.upsertFantasyRoundGames(games));
  }

  getFantasyRoundGames(roundNumber: number): Promise<FantasyRoundGame[]> {
    return this.exec("getFantasyRoundGames", (r) => r.getFantasyRoundGames(roundNumber));
  }

  upsertFantasyRoundLogs(logs: Omit<FantasyGameLog, "updated_at">[]): Promise<void> {
    return this.exec("upsertFantasyRoundLogs", (r) => r.upsertFantasyRoundLogs(logs));
  }

  getFantasyRoundLogs(roundNumber: number): Promise<FantasyGameLog[]> {
    return this.exec("getFantasyRoundLogs", (r) => r.getFantasyRoundLogs(roundNumber));
  }

  getCachedFantasyFinalGameIds(roundNumber: number): Promise<string[]> {
    return this.exec("getCachedFantasyFinalGameIds", (r) =>
      r.getCachedFantasyFinalGameIds(roundNumber),
    );
  }

  upsertFantasySeasonStats(rows: Omit<FantasySeasonStatRow, "updated_at">[]): Promise<void> {
    return this.exec("upsertFantasySeasonStats", (r) => r.upsertFantasySeasonStats(rows));
  }

  getFantasySeasonStats(season: string): Promise<FantasySeasonStatRow[]> {
    return this.exec("getFantasySeasonStats", (r) => r.getFantasySeasonStats(season));
  }

  upsertPipelineHealth(input: UpsertPipelineHealthInput): Promise<PipelineHealth> {
    return this.exec("upsertPipelineHealth", (r) => r.upsertPipelineHealth(input));
  }

  getPipelineHealth(workerName: string): Promise<PipelineHealth | null> {
    return this.exec("getPipelineHealth", (r) => r.getPipelineHealth(workerName));
  }

  getAllPipelineHealth(): Promise<PipelineHealth[]> {
    return this.exec("getAllPipelineHealth", (r) => r.getAllPipelineHealth());
  }

  getSyncState<T>(key: string): Promise<T | null> {
    return this.exec("getSyncState", (r) => r.getSyncState<T>(key));
  }

  setSyncState<T>(key: string, value: T): Promise<void> {
    return this.exec("setSyncState", (r) => r.setSyncState(key, value));
  }

  getDbStats(): Promise<DbStats> {
    return this.exec("getDbStats", (r) => r.getDbStats());
  }
}
