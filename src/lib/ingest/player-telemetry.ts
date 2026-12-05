import { NBA_TEAMS } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository, PlayerTelemetryPatch } from "@/lib/db/repository";
import { normalizePlayerKeyName } from "@/lib/fantasy/scoring";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { CURRENT_NBA_SEASON, ingestFantasySeason } from "@/lib/ingest/fantasy";
import { fetchJsonWithHeaders } from "@/lib/ingest/http";
import { computeTrueShootingPct, parseIntSafe } from "@/lib/ingest/stats";
import type {
  ContractSummary,
  FantasySeasonStatRow,
  Game,
  Player,
  PlayerTelemetrySyncState,
  SeasonAverages,
  TelemetryPolicySnapshot,
  TransferWindowKind,
  TransferWindowStatus,
} from "@/lib/types";

export const TELEMETRY_SYNC_STATE_KEY = "player_telemetry:sync_state";
export const CONTRACT_SYNC_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const SALARY_CAP_2026_27 = 154_647_000;

export interface RawEspnContract {
  salary?: number;
  yearsRemaining?: number;
  minimumSalaryException?: boolean;
  tradeRestriction?: boolean;
  tradeKicker?: { active?: boolean; percentage?: number };
}

interface EspnRosterResponse {
  athletes?: Array<{
    id?: string;
    displayName?: string;
    jersey?: string;
    position?: { abbreviation?: string };
    contract?: RawEspnContract;
  }>;
}

export interface ParsedRosterAthlete {
  espnPlayerId: number | null;
  fullName: string;
  teamId: string;
  jersey: string | null;
  position: string | null;
  contract?: RawEspnContract;
}

const DEFAULT_SYNC_STATE: PlayerTelemetrySyncState = {
  finalizedGameIds: [],
  lastSeasonAvgSyncAt: null,
  lastSeasonAvgTriggerGameId: null,
  lastContractSyncAt: null,
  lastContractSyncWindow: null,
  lastContractSyncCount: 0,
  contractSyncCursor: 0,
};

export function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "Undisclosed";
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}M`;
  return `$${amount.toLocaleString("en-US")}`;
}

export async function loadTelemetrySyncState(
  repo: CourtWireRepository = getRepo(),
): Promise<PlayerTelemetrySyncState> {
  const saved = await repo.getSyncState<Partial<PlayerTelemetrySyncState>>(TELEMETRY_SYNC_STATE_KEY);
  return {
    finalizedGameIds: Array.isArray(saved?.finalizedGameIds) ? saved.finalizedGameIds : [],
    lastSeasonAvgSyncAt: saved?.lastSeasonAvgSyncAt ?? null,
    lastSeasonAvgTriggerGameId: saved?.lastSeasonAvgTriggerGameId ?? null,
    lastContractSyncAt: saved?.lastContractSyncAt ?? null,
    lastContractSyncWindow: saved?.lastContractSyncWindow ?? null,
    lastContractSyncCount: Number(saved?.lastContractSyncCount ?? 0),
    contractSyncCursor: Number(saved?.contractSyncCursor ?? 0),
  };
}

export async function saveTelemetrySyncState(
  repo: CourtWireRepository,
  state: PlayerTelemetrySyncState,
): Promise<void> {
  await repo.setSyncState(TELEMETRY_SYNC_STATE_KEY, state);
}

/**
 * Evaluates whether the NBA calendar is currently inside an active transaction/transfer window
 * where contracts and salaries can change:
 * - TRADE_DEADLINE: Jan 15 - Mar 5 (trade deadline & buyout market)
 * - OFFSEASON_FA: Jun 20 - Oct 25 (NBA Draft, free agency, training camp)
 */
export function evaluateTransferWindow(nowUtc: Date = new Date()): TransferWindowStatus {
  const year = nowUtc.getUTCFullYear();
  const month = nowUtc.getUTCMonth() + 1;
  const day = nowUtc.getUTCDate();
  const mmdd = month * 100 + day;

  if (mmdd >= 115 && mmdd <= 305) {
    return {
      isOpen: true,
      window: "TRADE_DEADLINE",
      label: "Trade Deadline & Buyout Window (Jan 15 – Mar 5)",
      nextWindowStart: `${year}-06-20`,
    };
  }

  if (mmdd >= 620 && mmdd <= 1025) {
    return {
      isOpen: true,
      window: "OFFSEASON_FA",
      label: "Offseason Free Agency & Camp Window (Jun 20 – Oct 25)",
      nextWindowStart: `${year + 1}-01-15`,
    };
  }

  const nextWindowStart =
    mmdd < 115 ? `${year}-01-15` : mmdd < 620 ? `${year}-06-20` : `${year + 1}-01-15`;

  return {
    isOpen: false,
    window: "CLOSED",
    label: "Regular Season Lock (Outside Transfer Windows)",
    nextWindowStart,
  };
}

export function shouldSyncContracts(
  state: PlayerTelemetrySyncState,
  nowUtc: Date = new Date(),
  options?: { force?: boolean },
): {
  shouldSync: boolean;
  reason:
    | "forced"
    | "initial_seed"
    | "in_progress_chunk"
    | "transfer_window_open"
    | "outside_transfer_window"
    | "transfer_window_cooldown";
  window: TransferWindowStatus;
} {
  const win = evaluateTransferWindow(nowUtc);

  if (options?.force) {
    return { shouldSync: true, reason: "forced", window: win };
  }
  if ((state.contractSyncCursor ?? 0) > 0) {
    return { shouldSync: true, reason: "in_progress_chunk", window: win };
  }
  if (!state.lastContractSyncAt) {
    return { shouldSync: true, reason: "initial_seed", window: win };
  }
  if (!win.isOpen) {
    return { shouldSync: false, reason: "outside_transfer_window", window: win };
  }
  if (state.lastContractSyncWindow !== win.window) {
    return { shouldSync: true, reason: "transfer_window_open", window: win };
  }

  const elapsed = nowUtc.getTime() - Date.parse(state.lastContractSyncAt);
  if (!Number.isFinite(elapsed) || elapsed >= CONTRACT_SYNC_COOLDOWN_MS) {
    return { shouldSync: true, reason: "transfer_window_open", window: win };
  }

  return { shouldSync: false, reason: "transfer_window_cooldown", window: win };
}

export function canonicalGameKey(
  g: Pick<Game, "game_date" | "away_team_id" | "home_team_id">,
): string {
  return `${g.game_date}:${g.away_team_id}:${g.home_team_id}`;
}

export function detectNewlyFinalGames<
  T extends Pick<Game, "game_id" | "game_date" | "away_team_id" | "home_team_id" | "status">,
>(games: T[], finalizedIds: string[]): T[] {
  const seen = new Set(finalizedIds);
  for (const g of games) {
    if (seen.has(g.game_id)) {
      seen.add(canonicalGameKey(g));
    }
  }
  const newlyFinal: T[] = [];
  const addedCanonical = new Set<string>();

  for (const g of games) {
    if (g.status !== "FINAL") continue;
    const cKey = canonicalGameKey(g);
    if (seen.has(g.game_id) || seen.has(cKey) || addedCanonical.has(cKey)) {
      continue;
    }
    addedCanonical.add(cKey);
    newlyFinal.push(g);
  }

  return newlyFinal;
}

export function mergeFinalizedGameIds(
  existing: string[],
  gamesToMark: Pick<Game, "game_id" | "game_date" | "away_team_id" | "home_team_id">[],
  maxEntries = 240,
): string[] {
  const merged = [...existing];
  const seen = new Set(merged);
  for (const g of gamesToMark) {
    for (const key of [g.game_id, canonicalGameKey(g)]) {
      if (key && !seen.has(key)) {
        seen.add(key);
        merged.push(key);
      }
    }
  }
  if (merged.length > maxEntries) {
    return merged.slice(merged.length - maxEntries);
  }
  return merged;
}

export function deriveSeasonAveragesFromFantasyRow(
  row: FantasySeasonStatRow,
  syncedAt: string,
  triggerGameId?: string,
): SeasonAverages {
  const gp = Math.max(0, row.gp);
  if (gp <= 0) {
    return {
      season: row.season || CURRENT_NBA_SEASON,
      gp: 0,
      min: "0.0",
      synced_at: syncedAt,
      synced_after_game_id: triggerGameId,
    };
  }

  const perGame = (total: number) => Number((total / gp).toFixed(1));
  const pct = (made: number, att: number) =>
    att > 0 ? Number(((made / att) * 100).toFixed(1)) : 0;

  return {
    season: row.season || CURRENT_NBA_SEASON,
    gp,
    min: Number.isFinite(row.avg_min) ? row.avg_min.toFixed(1) : "0.0",
    pts: perGame(row.pts),
    reb: perGame(row.reb),
    ast: perGame(row.ast),
    stl: perGame(row.stl),
    blk: perGame(row.blk),
    fg_pct: pct(row.fgm, row.fga),
    fg3_pct: pct(row.fg3m, row.fg3a),
    ft_pct: pct(row.ftm, row.fta),
    ts_pct: computeTrueShootingPct(row.pts, row.fga, row.fta),
    synced_at: syncedAt,
    synced_after_game_id: triggerGameId,
  };
}

function buildPlayerLookup(allPlayers: Player[]) {
  const byEspnId = new Map<number, Player>();
  const byTeamAndName = new Map<string, Player>();
  const byName = new Map<string, Player>();
  const usedEspnIds = new Map<number, string>();

  for (const p of allPlayers) {
    if (p.espn_player_id != null) {
      byEspnId.set(p.espn_player_id, p);
      usedEspnIds.set(p.espn_player_id, p.id);
    }
    const norm = normalizePlayerKeyName(p.full_name);
    if (p.team_id) {
      byTeamAndName.set(`${p.team_id}:${norm}`, p);
    }
    if (!byName.has(norm)) {
      byName.set(norm, p);
    }
  }

  const findMatch = (espnPlayerId: number | null, teamId: string | null, fullName: string) => {
    const norm = normalizePlayerKeyName(fullName);
    return (
      (espnPlayerId != null ? byEspnId.get(espnPlayerId) : undefined) ??
      (teamId ? byTeamAndName.get(`${teamId}:${norm}`) : undefined) ??
      byName.get(norm) ??
      null
    );
  };

  const reserveEspnId = (player: Player, espnPlayerId: number | null): number | null => {
    if (player.espn_player_id != null || espnPlayerId == null) return null;
    const owner = usedEspnIds.get(espnPlayerId);
    if (owner && owner !== player.id) return null;
    usedEspnIds.set(espnPlayerId, player.id);
    return espnPlayerId;
  };

  return { findMatch, reserveEspnId };
}

export async function applyFantasySeasonStatsToPlayers(
  repo: CourtWireRepository = getRepo(),
  options?: {
    rows?: FantasySeasonStatRow[];
    skipLiveTeamIds?: Set<string>;
    triggerGameId?: string;
    syncedAt?: string;
  },
): Promise<number> {
  const rows = options?.rows ?? (await repo.getFantasySeasonStats(CURRENT_NBA_SEASON));
  if (rows.length === 0) return 0;

  const allPlayers = await repo.getAllPlayers();
  if (allPlayers.length === 0) return 0;

  const syncedAt = options?.syncedAt ?? new Date().toISOString();
  const { findMatch, reserveEspnId } = buildPlayerLookup(allPlayers);
  const patches: PlayerTelemetryPatch[] = [];
  const patchedIds = new Set<string>();

  for (const row of rows) {
    if (row.gp <= 0) continue;
    const matched = findMatch(row.espn_player_id ?? null, row.team_id, row.player_name);
    if (!matched || patchedIds.has(matched.id)) continue;

    const effectiveTeam = matched.team_id ?? row.team_id;
    const hasExistingAvg =
      matched.season_averages && matched.season_averages.pts !== undefined;
    if (options?.skipLiveTeamIds?.has(effectiveTeam) && hasExistingAvg) {
      continue;
    }

    patchedIds.add(matched.id);
    const espnToSet = reserveEspnId(matched, row.espn_player_id ?? null);
    patches.push({
      player_id: matched.id,
      espn_player_id: espnToSet,
      team_id: matched.team_id ? null : row.team_id,
      position: matched.position ? null : row.position,
      season_averages: deriveSeasonAveragesFromFantasyRow(
        row,
        syncedAt,
        options?.triggerGameId,
      ),
    });
  }

  return await repo.bulkUpdatePlayerTelemetry(patches);
}

/**
 * Updates season averages strictly after a game reaches FINAL status (never live mid-game).
 */
export async function syncPostGameSeasonAverages(
  repo: CourtWireRepository = getRepo(),
  options?: {
    games?: Game[];
    force?: boolean;
    syncIfEmpty?: boolean;
    nowUtc?: Date;
  },
): Promise<{
  synced: boolean;
  reason: "newly_final_games" | "empty_season_stats" | "forced" | "no_newly_final_games";
  newlyFinalGameIds: string[];
  playersUpdated: number;
  seasonRowsCount: number;
}> {
  const nowIso = (options?.nowUtc ?? new Date()).toISOString();
  const syncState = await loadTelemetrySyncState(repo);
  const games = options?.games ?? (await repo.getGames(30));
  const newlyFinal = detectNewlyFinalGames(games, syncState.finalizedGameIds);
  const existingRows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);

  let reason: "newly_final_games" | "empty_season_stats" | "forced" | "no_newly_final_games" =
    "no_newly_final_games";

  if (options?.force) {
    reason = "forced";
  } else if (newlyFinal.length > 0) {
    reason = "newly_final_games";
  } else if (options?.syncIfEmpty && existingRows.length === 0) {
    reason = "empty_season_stats";
  }

  if (reason === "no_newly_final_games") {
    return {
      synced: false,
      reason,
      newlyFinalGameIds: [],
      playersUpdated: 0,
      seasonRowsCount: existingRows.length,
    };
  }

  // Keep live/halftime teams' existing pre-game season averages untouched until their game is FINAL
  const skipLiveTeamIds = new Set<string>();
  for (const g of games) {
    if (g.status === "LIVE" || g.status === "HALFTIME") {
      skipLiveTeamIds.add(g.away_team_id);
      skipLiveTeamIds.add(g.home_team_id);
    }
  }

  await ingestFantasySeason(repo, { force: Boolean(options?.force) });
  const freshRows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);

  const triggerGameId = newlyFinal[0]?.game_id ?? reason;
  const playersUpdated = await applyFantasySeasonStatsToPlayers(repo, {
    rows: freshRows,
    skipLiveTeamIds,
    triggerGameId,
    syncedAt: nowIso,
  });

  const allFinalGames = games.filter((g) => g.status === "FINAL");
  const updatedState: PlayerTelemetrySyncState = {
    ...syncState,
    finalizedGameIds: mergeFinalizedGameIds(
      syncState.finalizedGameIds,
      newlyFinal.length > 0 ? newlyFinal : allFinalGames,
    ),
    lastSeasonAvgSyncAt: nowIso,
    lastSeasonAvgTriggerGameId: triggerGameId,
  };
  await saveTelemetrySyncState(repo, updatedState);

  return {
    synced: true,
    reason,
    newlyFinalGameIds: newlyFinal.map((g) => g.game_id),
    playersUpdated,
    seasonRowsCount: freshRows.length,
  };
}

export function buildContractSummaryFromEspn(
  rawContract: RawEspnContract | undefined,
  isTwoWayHint: boolean,
  syncedAt: string,
  windowKind: TransferWindowKind,
  existingContract?: ContractSummary,
): { contract: ContractSummary; isTwoWay: boolean } {
  const salaryNum = rawContract ? parseIntSafe(rawContract.salary, 0) : 0;

  if (salaryNum > 0 && rawContract) {
    const isTwoWay = salaryNum < 700_000 || isTwoWayHint;
    const yrsRaw = rawContract.yearsRemaining;
    const yearsRemaining =
      yrsRaw != null && Number.isFinite(Number(yrsRaw)) && Number(yrsRaw) > 0
        ? Math.trunc(Number(yrsRaw))
        : undefined;

    return {
      isTwoWay,
      contract: {
        salary_current: formatUsdCompact(salaryNum),
        salary_numeric: salaryNum,
        ...(yearsRemaining !== undefined ? { years_remaining: yearsRemaining } : {}),
        contract_type: isTwoWay
          ? "Two-Way Contract"
          : rawContract.minimumSalaryException
            ? "Veteran Minimum Exception"
            : salaryNum >= 35_000_000
              ? "Max / Designated Veteran Extension"
              : "Standard NBA Contract",
        cap_hit_pct: Number(((salaryNum / SALARY_CAP_2026_27) * 100).toFixed(1)),
        apron_note: rawContract.tradeRestriction
          ? "Trade restriction active under CBA"
          : rawContract.tradeKicker?.active
            ? `Includes ${rawContract.tradeKicker.percentage ?? 15}% Trade Kicker`
            : "Trade-eligible under First/Second Apron matching rules",
        source: "ESPN / NBA CBA Feed",
        synced_at: syncedAt,
        sync_window: windowKind,
      },
    };
  }

  if (existingContract?.salary_numeric && existingContract.salary_numeric > 0) {
    return {
      isTwoWay: isTwoWayHint,
      contract: {
        ...existingContract,
        synced_at: syncedAt,
        sync_window: windowKind,
      },
    };
  }

  return {
    isTwoWay: isTwoWayHint,
    contract: {
      salary_current: "Undisclosed",
      salary_numeric: 0,
      contract_type: isTwoWayHint ? "Two-Way Contract" : "Standard NBA Contract",
      apron_note: "Pending official NBA CBA salary filing",
      source: "ESPN / NBA CBA Feed",
      synced_at: syncedAt,
      sync_window: windowKind,
    },
  };
}

export async function fetchEspnTeamRosterContracts(
  espnTeamId: number,
  teamCode: string,
): Promise<ParsedRosterAthlete[]> {
  const url = `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/${espnTeamId}/roster`;
  const data = await fetchJsonWithHeaders<EspnRosterResponse>(url, { timeoutMs: 6000 });
  const results: ParsedRosterAthlete[] = [];

  for (const ath of data.athletes ?? []) {
    const fullName = ath.displayName?.trim();
    if (!fullName) continue;
    const espnNum = ath.id ? parseIntSafe(ath.id, 0) : 0;
    results.push({
      espnPlayerId: espnNum > 0 ? espnNum : null,
      fullName,
      teamId: teamCode,
      jersey: ath.jersey ?? null,
      position: ath.position?.abbreviation ?? null,
      contract: ath.contract,
    });
  }

  return results;
}

export async function syncSingleTeamContractsFromEspn(
  teamId: string,
  repo: CourtWireRepository = getRepo(),
  nowUtc: Date = new Date(),
): Promise<number> {
  const team = NBA_TEAMS.find((t) => t.id === teamId);
  if (!team) return 0;

  const roster = await fetchEspnTeamRosterContracts(team.espn_team_id, team.id);
  if (roster.length === 0) return 0;

  const allPlayers = await repo.getAllPlayers();
  const { findMatch, reserveEspnId } = buildPlayerLookup(allPlayers);
  const nowIso = nowUtc.toISOString();
  const win = evaluateTransferWindow(nowUtc);

  const patches: PlayerTelemetryPatch[] = [];
  const patchedIds = new Set<string>();

  for (const ath of roster) {
    const matched = findMatch(ath.espnPlayerId, ath.teamId, ath.fullName);
    if (!matched || patchedIds.has(matched.id)) continue;
    patchedIds.add(matched.id);

    const espnToSet = reserveEspnId(matched, ath.espnPlayerId);
    const { contract, isTwoWay } = buildContractSummaryFromEspn(
      ath.contract,
      matched.is_two_way,
      nowIso,
      win.window,
      matched.contract_summary,
    );

    patches.push({
      player_id: matched.id,
      espn_player_id: espnToSet,
      team_id: matched.team_id ? null : ath.teamId,
      jersey_number: matched.jersey_number ? null : ath.jersey,
      position: matched.position ? null : ath.position,
      is_two_way: isTwoWay,
      contract_summary: contract,
    });
  }

  return await repo.bulkUpdatePlayerTelemetry(patches);
}

/**
 * Refreshes player contracts & salaries ONLY during open NBA transfer windows
 * (Trade Deadline / Offseason FA) or for a one-time initial seed when never synced.
 */
export async function syncContractsIfTransferWindow(
  repo: CourtWireRepository = getRepo(),
  options?: {
    force?: boolean;
    nowUtc?: Date;
    maxTeamsPerRun?: number;
  },
): Promise<{
  synced: boolean;
  reason: string;
  window: TransferWindowStatus;
  teamsProcessed: number;
  playersUpdated: number;
  completed: boolean;
}> {
  const nowUtc = options?.nowUtc ?? new Date();
  const nowIso = nowUtc.toISOString();
  const syncState = await loadTelemetrySyncState(repo);
  const decision = shouldSyncContracts(syncState, nowUtc, { force: options?.force });

  if (!decision.shouldSync) {
    return {
      synced: false,
      reason: decision.reason,
      window: decision.window,
      teamsProcessed: 0,
      playersUpdated: 0,
      completed: true,
    };
  }

  const startIdx = options?.force ? 0 : Math.max(0, syncState.contractSyncCursor ?? 0);
  const batchLimit = Math.max(1, options?.maxTeamsPerRun ?? NBA_TEAMS.length);
  const teamsSlice = NBA_TEAMS.slice(startIdx, startIdx + batchLimit);

  const cbResult = await executeWithCircuitBreaker<{
    teamsProcessed: number;
    playersUpdated: number;
  }>({
    workerName: "player_contracts",
    repo,
    bypassFallback: Boolean(options?.force),
    primary: async () => {
      const rosterEntries: ParsedRosterAthlete[] = [];
      const concurrency = 6;
      for (let i = 0; i < teamsSlice.length; i += concurrency) {
        const chunk = teamsSlice.slice(i, i + concurrency);
        const settled = await Promise.allSettled(
          chunk.map((t) => fetchEspnTeamRosterContracts(t.espn_team_id, t.id)),
        );
        for (const res of settled) {
          if (res.status === "fulfilled") {
            rosterEntries.push(...res.value);
          }
        }
      }

      if (rosterEntries.length === 0) {
        throw new Error("ESPN roster contract sync returned 0 athletes");
      }

      const allPlayers = await repo.getAllPlayers();
      const { findMatch, reserveEspnId } = buildPlayerLookup(allPlayers);
      const patches: PlayerTelemetryPatch[] = [];
      const patchedIds = new Set<string>();

      for (const ath of rosterEntries) {
        const matched = findMatch(ath.espnPlayerId, ath.teamId, ath.fullName);
        if (!matched || patchedIds.has(matched.id)) continue;
        patchedIds.add(matched.id);

        const espnToSet = reserveEspnId(matched, ath.espnPlayerId);
        const { contract, isTwoWay } = buildContractSummaryFromEspn(
          ath.contract,
          matched.is_two_way,
          nowIso,
          decision.window.window,
          matched.contract_summary,
        );

        patches.push({
          player_id: matched.id,
          espn_player_id: espnToSet,
          team_id: matched.team_id ? null : ath.teamId,
          jersey_number: matched.jersey_number ? null : ath.jersey,
          position: matched.position ? null : ath.position,
          is_two_way: isTwoWay,
          contract_summary: contract,
        });
      }

      const updated = await repo.bulkUpdatePlayerTelemetry(patches);
      return {
        teamsProcessed: teamsSlice.length,
        playersUpdated: updated,
      };
    },
    fallback: async () => {
      // Preserve cached DB contracts gracefully if ESPN roster endpoints fail
      return {
        teamsProcessed: 0,
        playersUpdated: 0,
      };
    },
    validate: (res) => res != null && typeof res.playersUpdated === "number",
  });

  const nextCursor = startIdx + teamsSlice.length;
  const completed = nextCursor >= NBA_TEAMS.length;
  const accumulated =
    (startIdx === 0 ? 0 : syncState.lastContractSyncCount) + cbResult.data.playersUpdated;

  const updatedState: PlayerTelemetrySyncState = {
    ...DEFAULT_SYNC_STATE,
    ...syncState,
    contractSyncCursor: completed ? 0 : nextCursor,
    lastContractSyncCount: accumulated,
    ...(completed
      ? {
          lastContractSyncAt: nowIso,
          lastContractSyncWindow: decision.window.window,
        }
      : {}),
  };
  await saveTelemetrySyncState(repo, updatedState);

  return {
    synced: true,
    reason: decision.reason,
    window: decision.window,
    teamsProcessed: cbResult.data.teamsProcessed,
    playersUpdated: cbResult.data.playersUpdated,
    completed,
  };
}

export async function getTelemetryPolicySnapshot(
  repo: CourtWireRepository = getRepo(),
  nowUtc: Date = new Date(),
): Promise<TelemetryPolicySnapshot> {
  const [syncState, win] = await Promise.all([
    loadTelemetrySyncState(repo),
    Promise.resolve(evaluateTransferWindow(nowUtc)),
  ]);

  return {
    contracts: {
      mode: "TRANSFER_WINDOW_ONLY",
      window: win.window,
      isOpen: win.isOpen,
      label: win.label,
      nextWindowStart: win.nextWindowStart,
      lastSyncAt: syncState.lastContractSyncAt,
      lastSyncWindow: syncState.lastContractSyncWindow,
      syncedCount: syncState.lastContractSyncCount,
    },
    seasonAverages: {
      mode: "POST_GAME_FINAL_ONLY",
      finalizedGamesTracked: syncState.finalizedGameIds.length,
      lastSyncAt: syncState.lastSeasonAvgSyncAt,
      lastTriggerGameId: syncState.lastSeasonAvgTriggerGameId,
    },
  };
}
