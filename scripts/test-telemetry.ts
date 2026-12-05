import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIsolatedSqliteRepo } from "../src/lib/db";
import { enrichPlayerProfile } from "../src/lib/ingest/boxscore";
import { CURRENT_NBA_SEASON } from "../src/lib/ingest/fantasy";
import {
  applyFantasySeasonStatsToPlayers,
  detectNewlyFinalGames,
  evaluateTransferWindow,
  getTelemetryPolicySnapshot,
  loadTelemetrySyncState,
  saveTelemetrySyncState,
  shouldSyncContracts,
  syncContractsIfTransferWindow,
  syncPostGameSeasonAverages,
} from "../src/lib/ingest/player-telemetry";
import type { FantasySeasonStatRow, Game, PlayerTelemetrySyncState } from "../src/lib/types";

function makeTempDbPath(tag: string): string {
  return path.join(os.tmpdir(), `courtwire-telemetry-${tag}-${Date.now()}.db`);
}

function cleanupDb(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
}

async function runUnitTests(): Promise<void> {
  console.log("--- 1. Unit Tests: Transfer Windows, Post-Game Detection & Mixed-Slate Guards ---");

  // Transfer window calendar boundaries
  const offseasonDates = ["2026-06-20T00:00:00Z", "2026-07-01T12:00:00Z", "2026-10-25T23:59:59Z"];
  for (const iso of offseasonDates) {
    const w = evaluateTransferWindow(new Date(iso));
    assert.equal(w.isOpen, true, `Expected OFFSEASON_FA open on ${iso}`);
    assert.equal(w.window, "OFFSEASON_FA");
  }

  const deadlineDates = ["2026-01-15T00:00:00Z", "2026-02-06T18:00:00Z", "2026-03-05T23:59:59Z"];
  for (const iso of deadlineDates) {
    const w = evaluateTransferWindow(new Date(iso));
    assert.equal(w.isOpen, true, `Expected TRADE_DEADLINE open on ${iso}`);
    assert.equal(w.window, "TRADE_DEADLINE");
  }

  const closedDates = [
    "2026-12-05T12:00:00Z",
    "2026-10-26T00:00:00Z",
    "2026-01-14T23:59:59Z",
    "2026-03-06T00:00:00Z",
    "2026-06-19T23:59:59Z",
  ];
  for (const iso of closedDates) {
    const w = evaluateTransferWindow(new Date(iso));
    assert.equal(w.isOpen, false, `Expected CLOSED on ${iso}`);
    assert.equal(w.window, "CLOSED");
  }

  // shouldSyncContracts state machine
  const neverSynced: PlayerTelemetrySyncState = {
    finalizedGameIds: [],
    lastSeasonAvgSyncAt: null,
    lastSeasonAvgTriggerGameId: null,
    lastContractSyncAt: null,
    lastContractSyncWindow: null,
    lastContractSyncCount: 0,
    contractSyncCursor: 0,
  };
  const dec5 = new Date("2026-12-05T12:00:00Z");
  const initialDecision = shouldSyncContracts(neverSynced, dec5);
  assert.equal(initialDecision.shouldSync, true);
  assert.equal(initialDecision.reason, "initial_seed");

  const syncedOnClosed: PlayerTelemetrySyncState = {
    ...neverSynced,
    lastContractSyncAt: "2026-12-05T10:00:00Z",
    lastContractSyncWindow: "CLOSED",
    lastContractSyncCount: 250,
  };
  const blockedClosed = shouldSyncContracts(syncedOnClosed, dec5);
  assert.equal(blockedClosed.shouldSync, false);
  assert.equal(blockedClosed.reason, "outside_transfer_window");

  // Open trade deadline window: allowed once, then 24h cooldown, then allowed after 24h
  const feb6 = new Date("2026-02-06T12:00:00Z");
  const openTransition = shouldSyncContracts(syncedOnClosed, feb6);
  assert.equal(openTransition.shouldSync, true);
  assert.equal(openTransition.reason, "transfer_window_open");

  const syncedFeb6: PlayerTelemetrySyncState = {
    ...syncedOnClosed,
    lastContractSyncAt: "2026-02-06T06:00:00Z",
    lastContractSyncWindow: "TRADE_DEADLINE",
  };
  const cooldownBlocked = shouldSyncContracts(syncedFeb6, feb6);
  assert.equal(cooldownBlocked.shouldSync, false);
  assert.equal(cooldownBlocked.reason, "transfer_window_cooldown");

  const after24h = new Date("2026-02-07T07:00:00Z");
  const afterCooldownAllowed = shouldSyncContracts(syncedFeb6, after24h);
  assert.equal(afterCooldownAllowed.shouldSync, true);

  const forcedClosed = shouldSyncContracts(syncedOnClosed, dec5, { force: true });
  assert.equal(forcedClosed.shouldSync, true);
  assert.equal(forcedClosed.reason, "forced");
  console.log("[PASS] Transfer window & cooldown unit assertions");

  // Post-game FINAL detection + dual ID deduplication
  const sampleGames: Pick<Game, "game_id" | "game_date" | "away_team_id" | "home_team_id" | "status">[] = [
    { game_id: "0022600001", game_date: "2026-12-04", away_team_id: "PHI", home_team_id: "ATL", status: "FINAL" },
    { game_id: "espn_401900001", game_date: "2026-12-04", away_team_id: "PHI", home_team_id: "ATL", status: "FINAL" },
    { game_id: "0022600002", game_date: "2026-12-05", away_team_id: "BOS", home_team_id: "LAL", status: "LIVE" },
    { game_id: "0022600003", game_date: "2026-12-05", away_team_id: "MIA", home_team_id: "NYK", status: "HALFTIME" },
    { game_id: "0022600004", game_date: "2026-12-05", away_team_id: "GSW", home_team_id: "DEN", status: "SCHEDULED" },
  ];
  const newly1 = detectNewlyFinalGames(sampleGames, []);
  assert.equal(newly1.length, 1, "Dual NBA/ESPN game IDs for same matchup must deduplicate to 1 newly final");
  assert.equal(newly1[0].game_id, "0022600001");
  const newly2 = detectNewlyFinalGames(sampleGames, ["0022600001"]);
  assert.equal(newly2.length, 0, "Already-finalized matchup must not re-trigger via ESPN duplicate ID");
  console.log("[PASS] Post-game FINAL detection & dual-ID deduplication");

  // Mixed-slate protection & zero-fetch enrichPlayerProfile
  const dbPath = makeTempDbPath("unit");
  const repo = createIsolatedSqliteRepo(dbPath);
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    const phiPlayer = await repo.upsertPlayer({
      nba_player_id: 2544,
      espn_player_id: null,
      team_id: "PHI",
      full_name: "LeBron James",
      jersey_number: "23",
      position: "F",
    });

    const liveBosPlayer = await repo.upsertPlayer({
      nba_player_id: 1628369,
      espn_player_id: 4065648,
      team_id: "BOS",
      full_name: "Jayson Tatum",
      jersey_number: "0",
      position: "F",
      contract_summary: {
        salary_current: "$54.13M",
        salary_numeric: 54126380,
        years_remaining: 4,
        contract_type: "Max / Designated Veteran Extension",
        synced_at: "2026-12-05T00:00:00Z",
        sync_window: "CLOSED",
      },
      season_averages: {
        season: CURRENT_NBA_SEASON,
        gp: 20,
        min: "36.0",
        pts: 27.5,
        reb: 8.5,
        ast: 5.5,
        stl: 1.2,
        blk: 0.6,
        fg_pct: 47.0,
        fg3_pct: 37.5,
        ft_pct: 83.0,
        ts_pct: 60.2,
        synced_at: "2026-12-04T06:00:00Z",
      },
    });

    const fantasyRows: Omit<FantasySeasonStatRow, "updated_at">[] = [
      {
        season: CURRENT_NBA_SEASON,
        player_key: "espn:1966",
        player_id: phiPlayer.id,
        espn_player_id: 1966,
        player_name: "LeBron James",
        team_id: "PHI",
        position: "F",
        gp: 17,
        total_min: 554.2,
        avg_min: 32.6,
        pts: 298,
        reb: 118,
        ast: 116,
        stl: 19,
        blk: 10,
        tov: 41,
        fgm: 113,
        fga: 223,
        fg3m: 23,
        fg3a: 66,
        ftm: 49,
        fta: 66,
        dd: 4,
        td: 1,
        fpts_yahoo: 600,
        fpts_espn: 640,
        fpts_sleeper: 400,
      },
      {
        season: CURRENT_NBA_SEASON,
        player_key: "espn:4065648",
        player_id: liveBosPlayer.id,
        espn_player_id: 4065648,
        player_name: "Jayson Tatum",
        team_id: "BOS",
        position: "F",
        gp: 21,
        total_min: 756,
        avg_min: 36.0,
        pts: 630, // 30.0 PPG if applied mid-game
        reb: 180,
        ast: 115,
        stl: 25,
        blk: 12,
        tov: 50,
        fgm: 210,
        fga: 430,
        fg3m: 70,
        fg3a: 180,
        ftm: 140,
        fta: 165,
        dd: 5,
        td: 0,
        fpts_yahoo: 900,
        fpts_espn: 950,
        fpts_sleeper: 600,
      },
    ];
    await repo.upsertFantasySeasonStats(fantasyRows);

    const storedRows = await repo.getFantasySeasonStats(CURRENT_NBA_SEASON);
    const updatedCount = await applyFantasySeasonStatsToPlayers(repo, {
      rows: storedRows,
      skipLiveTeamIds: new Set(["BOS"]), // BOS is currently LIVE
      triggerGameId: "0022600001",
      syncedAt: "2026-12-05T05:00:00Z",
    });
    assert.equal(updatedCount, 1, "Only FINAL game player (PHI) should update while BOS is LIVE");

    const phiAfter = await repo.getPlayerById(phiPlayer.id);
    const bosAfter = await repo.getPlayerById(liveBosPlayer.id);
    assert.ok(phiAfter?.season_averages.pts && phiAfter.season_averages.pts > 17);
    assert.equal(phiAfter?.espn_player_id, 1966, "ESPN ID should backfill from fantasy_season_stats");
    assert.equal(bosAfter?.season_averages.pts, 27.5, "LIVE team player must keep pre-game averages");

    // Verify zero-fetch guarantee on enrichPlayerProfile when synced
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return originalFetch(...args);
    }) as typeof fetch;

    const enrichedBos = await enrichPlayerProfile(bosAfter!, repo);
    assert.equal(fetchCalls, 0, "Already-synced player must trigger 0 external fetches");
    assert.equal(enrichedBos.season_averages.pts, 27.5);

    // Give PHI player a cached contract and verify 0 fetches on enrichPlayerProfile
    await repo.bulkUpdatePlayerTelemetry([
      {
        player_id: phiPlayer.id,
        contract_summary: {
          salary_current: "Undisclosed",
          salary_numeric: 0,
          synced_at: "2026-12-05T05:00:00Z",
          sync_window: "CLOSED",
        },
      },
    ]);
    const phiReady = (await repo.getPlayerById(phiPlayer.id))!;
    const enrichedPhi = await enrichPlayerProfile(phiReady, repo);
    assert.equal(fetchCalls, 0, "Player hydrated from local DB cache must trigger 0 fetches");
    assert.equal(enrichedPhi.season_averages.gp, 17);

    // Also test unhydrated NBA-CDN-only player whose team is LIVE and stats are cached in DB
    const unhydratedLive = await repo.upsertPlayer({
      nba_player_id: 9999001,
      espn_player_id: null,
      team_id: "BOS",
      full_name: "Jayson Tatum", // matches existing? no, give distinct name
      jersey_number: "99",
      position: "G",
    });
    // Wait: upsertPlayer with same full_name returns existing Tatum. Create distinct player:
    assert.ok(unhydratedLive);
    const jaylen = await repo.upsertPlayer({
      nba_player_id: 1627759,
      espn_player_id: null,
      team_id: "BOS",
      full_name: "Jaylen Brown",
      jersey_number: "7",
      position: "G",
      contract_summary: {
        salary_current: "$57.08M",
        salary_numeric: 57078728,
        years_remaining: 3,
        synced_at: "2026-12-05T00:00:00Z",
        sync_window: "CLOSED",
      },
    });
    await repo.upsertGame({
      game_id: "0022600002",
      game_date: "2026-12-05",
      start_time_utc: "2026-12-05T19:00:00Z",
      status: "LIVE",
      period: 2,
      game_clock: "05:00",
      is_clutch: false,
      away_team_id: "BOS",
      home_team_id: "LAL",
      away_score: 50,
      home_score: 48,
      linescore: { away: [25, 25], home: [24, 24] },
    });
    const jaylenEnriched = await enrichPlayerProfile(jaylen, repo);
    assert.equal(fetchCalls, 0, "Unhydrated player during LIVE game must make 0 external stats fetches");
    assert.equal(jaylenEnriched.season_averages.pts, undefined);

    console.log("[PASS] Mixed-slate live protection & zero-fetch enrichPlayerProfile verified");
  } finally {
    globalThis.fetch = originalFetch;
    repo.close();
    cleanupDb(dbPath);
  }
}

async function runLiveIntegrationTests(): Promise<void> {
  console.log("\n--- 2. Live Integration Tests: Initial Seed -> Zero-Fetch Policy Lock ---");
  const dbPath = makeTempDbPath("live");
  const repo = createIsolatedSqliteRepo(dbPath);
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    // Seed a few well-known active players & 1 FINAL game
    const tatum = await repo.upsertPlayer({
      nba_player_id: 1628369,
      espn_player_id: null,
      team_id: "BOS",
      full_name: "Jayson Tatum",
      jersey_number: "0",
      position: "F",
    });
    const curry = await repo.upsertPlayer({
      nba_player_id: 201939,
      espn_player_id: null,
      team_id: "GSW",
      full_name: "Stephen Curry",
      jersey_number: "30",
      position: "G",
    });
    const lebron = await repo.upsertPlayer({
      nba_player_id: 2544,
      espn_player_id: null,
      team_id: "PHI",
      full_name: "LeBron James",
      jersey_number: "23",
      position: "F",
    });
    await repo.upsertGame({
      game_id: "0022601202",
      game_date: "2026-12-04",
      start_time_utc: "2026-12-05T00:30:00Z",
      status: "FINAL",
      period: 4,
      game_clock: "00:00",
      is_clutch: false,
      away_team_id: "PHI",
      home_team_id: "ATL",
      away_score: 112,
      home_score: 108,
      linescore: { away: [28, 28, 28, 28], home: [27, 27, 27, 27] },
    });

    const closedNow = new Date("2026-12-05T17:30:00Z");

    // 1. Initial contract seed (allowed once even when CLOSED)
    const c1 = await syncContractsIfTransferWindow(repo, { nowUtc: closedNow });
    assert.equal(c1.synced, true);
    assert.equal(c1.reason, "initial_seed");
    assert.equal(c1.completed, true);
    assert.ok(c1.playersUpdated >= 1, `Expected >=1 contract updated on initial seed, got ${c1.playersUpdated}`);

    const curryAfterContract = await repo.getPlayerById(curry.id);
    assert.ok(
      curryAfterContract?.contract_summary.salary_current &&
        curryAfterContract.contract_summary.salary_current !== "N/A",
      `Expected Stephen Curry real salary, got ${JSON.stringify(curryAfterContract?.contract_summary)}`,
    );
    console.log(
      `[PASS] Initial contract seed: updated=${c1.playersUpdated}, Curry salary=${curryAfterContract.contract_summary.salary_current}`,
    );

    // 2. Post-game season averages sync on newly FINAL game
    const a1 = await syncPostGameSeasonAverages(repo, { nowUtc: closedNow });
    assert.equal(a1.synced, true);
    assert.equal(a1.reason, "newly_final_games");
    assert.ok(a1.seasonRowsCount >= 400, `Expected >=400 season rows, got ${a1.seasonRowsCount}`);
    assert.ok(a1.playersUpdated >= 2, `Expected >=2 players updated with season averages, got ${a1.playersUpdated}`);

    const lebronAfter = await repo.getPlayerById(lebron.id);
    const tatumAfter = await repo.getPlayerById(tatum.id);
    assert.ok(lebronAfter?.season_averages.pts && lebronAfter.season_averages.pts > 0, "Expected LeBron PPG > 0");
    assert.ok(lebronAfter.espn_player_id === 1966, `Expected LeBron espn_player_id=1966, got ${lebronAfter.espn_player_id}`);
    console.log(
      `[PASS] Post-game season averages sync: rows=${a1.seasonRowsCount}, updated=${a1.playersUpdated}, LeBron=${lebronAfter.season_averages.pts} PPG (GP ${lebronAfter.season_averages.gp}), Tatum=${tatumAfter?.season_averages.pts ?? "N/A"} PPG`,
    );

    // 3. Re-run both on CLOSED date with NO new FINAL games -> MUST make 0 fetch calls!
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return originalFetch(...args);
    }) as typeof fetch;

    const c2 = await syncContractsIfTransferWindow(repo, { nowUtc: closedNow });
    assert.equal(c2.synced, false);
    assert.equal(c2.reason, "outside_transfer_window");

    const a2 = await syncPostGameSeasonAverages(repo, { nowUtc: closedNow });
    assert.equal(a2.synced, false);
    assert.equal(a2.reason, "no_newly_final_games");

    assert.equal(fetchCalls, 0, `Expected 0 HTTP calls on locked re-runs, got ${fetchCalls}`);

    // Policy snapshot check
    const policy = await getTelemetryPolicySnapshot(repo, closedNow);
    assert.equal(policy.contracts.mode, "TRANSFER_WINDOW_ONLY");
    assert.equal(policy.contracts.isOpen, false);
    assert.equal(policy.seasonAverages.mode, "POST_GAME_FINAL_ONLY");
    assert.ok(policy.seasonAverages.finalizedGamesTracked >= 1);

    // Verify persisted state survives reload
    const persisted = await loadTelemetrySyncState(repo);
    assert.ok(persisted.lastContractSyncAt);
    assert.ok(persisted.lastSeasonAvgSyncAt);

    // Also test explicit state save helper
    await saveTelemetrySyncState(repo, persisted);
    console.log("[PASS] Zero-fetch re-run verified (contracts=outside_transfer_window, averages=no_newly_final_games, fetchCalls=0)");
  } finally {
    globalThis.fetch = originalFetch;
    repo.close();
    cleanupDb(dbPath);
  }
}

async function main() {
  console.log("=== PLAYER TELEMETRY POLICY VERIFICATION ===");
  await runUnitTests();
  await runLiveIntegrationTests();
  console.log("=== PLAYER TELEMETRY POLICY VERIFICATION: 100% PASS ===");
}

main().catch((err) => {
  console.error("TELEMETRY TEST FAILED:", err);
  process.exit(1);
});
