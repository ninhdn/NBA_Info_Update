import assert from "node:assert/strict";
import { getRepo } from "../src/lib/db";
import {
  aggregateFantasyRound,
  aggregateFantasySeason,
  computeDoubleTriple,
  computeEspnFpts,
  computeSleeperFpts,
  computeYahooFpts,
  getFantasyRoundWindow,
  parseMinutesToDecimal,
} from "../src/lib/fantasy/scoring";
import {
  buildFantasyRoundPayload,
  buildFantasySeasonPayload,
  ingestFantasyRound,
  ingestFantasySeason,
} from "../src/lib/ingest/fantasy";
import type { FantasyGameLog, FantasyRoundGame, FantasySeasonStatRow } from "../src/lib/types";

async function main() {
  console.log("=== GATE 3: NBA FANTASY SCORING ENGINE & LIVE ROUND + SEASON TEST ===");

  // 1. Unit assertions for FPTS formulas & helpers
  const line = {
    pts: 28,
    reb: 10,
    ast: 11,
    stl: 2,
    blk: 1,
    tov: 3,
    fgm: 10,
    fga: 18,
    fg3m: 3,
    ftm: 5,
    fta: 6,
  };
  const { dd, td } = computeDoubleTriple(line);
  assert.equal(dd, 1, "Expected Double-Double = 1");
  assert.equal(td, 1, "Expected Triple-Double = 1");
  assert.equal(computeYahooFpts(line), 62.5);
  assert.equal(computeEspnFpts(line), 70);
  assert.equal(computeSleeperFpts(line, dd, td), 42.5);

  const nonDd = computeDoubleTriple({ pts: 18, reb: 9, ast: 4, stl: 1, blk: 0 });
  assert.deepEqual(nonDd, { dd: 0, td: 0 });

  assert.equal(parseMinutesToDecimal("34:30"), 34.5);
  assert.equal(parseMinutesToDecimal("00:00"), 0);
  assert.equal(parseMinutesToDecimal(""), 0);

  const w0 = getFantasyRoundWindow(0);
  assert.equal(w0.dates.length, 7);
  assert.ok(w0.round_number >= 1);
  assert.equal(w0.status, "LIVE");
  assert.equal(getFantasyRoundWindow(-1).status, "FINAL");
  assert.equal(getFantasyRoundWindow(1).status, "UPCOMING");
  console.log("[PASS] Unit assertions (Yahoo/ESPN/Sleeper FPTS, DD/TD, MIN, Round Calendar)");

  // 2. Edge cases on aggregateFantasyRound & aggregateFantasySeason
  const repo = getRepo();
  const teams = await repo.getTeams();
  const emptyAgg = aggregateFantasyRound([], [], teams, []);
  assert.equal(emptyAgg.length, 0);

  const sampleGames: FantasyRoundGame[] = [
    {
      round_number: 99,
      game_id: "g1",
      espn_event_id: "1",
      game_date: w0.dates[0],
      start_time_utc: `${w0.dates[0]}T23:00:00Z`,
      status: "FINAL",
      away_team_id: "BOS",
      home_team_id: "LAL",
      away_score: 110,
      home_score: 105,
      updated_at: new Date().toISOString(),
    },
  ];
  const sampleLogs: FantasyGameLog[] = [
    {
      round_number: 99,
      game_id: "g1",
      game_date: w0.dates[0],
      player_key: "p_zero_fg",
      player_id: null,
      player_name: "Defensive Specialist",
      team_id: "BOS",
      opponent_id: "LAL",
      position: "F",
      is_starter: false,
      minutes: "14:00",
      pts: 0,
      reb: 5,
      ast: 2,
      stl: 1,
      blk: 2,
      tov: 0,
      fgm: 0,
      fga: 0,
      fg3m: 0,
      fg3a: 0,
      ftm: 0,
      fta: 0,
      plus_minus: 4,
      dd: 0,
      td: 0,
      fpts_yahoo: 18,
      fpts_espn: 21,
      fpts_sleeper: 13,
      updated_at: new Date().toISOString(),
    },
    {
      round_number: 99,
      game_id: "g1",
      game_date: w0.dates[0],
      player_key: "p_dnp",
      player_id: null,
      player_name: "DNP Bench",
      team_id: "LAL",
      opponent_id: "BOS",
      position: "G",
      is_starter: false,
      minutes: "00:00",
      pts: 0,
      reb: 0,
      ast: 0,
      stl: 0,
      blk: 0,
      tov: 0,
      fgm: 0,
      fga: 0,
      fg3m: 0,
      fg3a: 0,
      ftm: 0,
      fta: 0,
      plus_minus: 0,
      dd: 0,
      td: 0,
      fpts_yahoo: 0,
      fpts_espn: 0,
      fpts_sleeper: 0,
      updated_at: new Date().toISOString(),
    },
  ];
  const edgeAgg = aggregateFantasyRound(sampleLogs, sampleGames, teams, []);
  assert.equal(edgeAgg.length, 1, "Expected DNP row filtered out cleanly");
  assert.equal(edgeAgg[0].fg_pct, 0);
  assert.equal(edgeAgg[0].ft_pct, 0);
  assert.ok(Number.isFinite(edgeAgg[0].nine_cat_value));

  const seasonRows: FantasySeasonStatRow[] = [
    {
      season: "2026-27",
      player_key: "s_zero_gp",
      player_id: null,
      espn_player_id: null,
      player_name: "Inactive Guy",
      team_id: "BOS",
      position: "G",
      gp: 0,
      total_min: 0,
      avg_min: 0,
      pts: 0,
      reb: 0,
      ast: 0,
      stl: 0,
      blk: 0,
      tov: 0,
      fgm: 0,
      fga: 0,
      fg3m: 0,
      fg3a: 0,
      ftm: 0,
      fta: 0,
      dd: 0,
      td: 0,
      fpts_yahoo: 0,
      fpts_espn: 0,
      fpts_sleeper: 0,
      updated_at: new Date().toISOString(),
    },
    {
      season: "2026-27",
      player_key: "s_valid",
      player_id: null,
      espn_player_id: null,
      player_name: "Bench Rebounder",
      team_id: "LAL",
      position: "C",
      gp: 4,
      total_min: 48,
      avg_min: 12,
      pts: 0,
      reb: 24,
      ast: 4,
      stl: 4,
      blk: 8,
      tov: 4,
      fgm: 0,
      fga: 0,
      fg3m: 0,
      fg3a: 0,
      ftm: 0,
      fta: 0,
      dd: 0,
      td: 0,
      fpts_yahoo: 66.8,
      fpts_espn: 76,
      fpts_sleeper: 48,
      updated_at: new Date().toISOString(),
    },
  ];
  const emptySeasonAgg = aggregateFantasySeason([], teams, []);
  assert.equal(emptySeasonAgg.length, 0);
  const edgeSeasonAgg = aggregateFantasySeason(seasonRows, teams, []);
  assert.equal(edgeSeasonAgg.length, 1, "Expected 0-GP season row filtered out");
  assert.equal(edgeSeasonAgg[0].fg_pct, 0);
  assert.equal(edgeSeasonAgg[0].ft_pct, 0);
  assert.ok(Number.isFinite(edgeSeasonAgg[0].fpg_yahoo) && Number.isFinite(edgeSeasonAgg[0].nine_cat_value));
  console.log("[PASS] Edge cases (Round & Season empty, 0 GP/FGA/FTA, DNP filter, zero NaN/Infinity)");

  // 3. Live round ingestion & incremental cache idempotency check
  const ing1 = await ingestFantasyRound(0, repo);
  assert.ok(ing1.gamesCount >= 25, `Expected >=25 games in current round, got ${ing1.gamesCount}`);
  assert.ok(ing1.logsCount >= 300, `Expected >=300 player logs in current round, got ${ing1.logsCount}`);

  const ing2 = await ingestFantasyRound(0, repo);
  assert.equal(ing2.gamesCount, ing1.gamesCount, "Games count changed on idempotent re-run");
  assert.equal(ing2.logsCount, ing1.logsCount, "Logs count changed on idempotent re-run");
  assert.ok(
    ing2.fetchedBoxCount <= 15,
    `Expected cached FINAL games to be skipped on 2nd run, fetched ${ing2.fetchedBoxCount}`,
  );
  console.log(
    `[PASS] Live Fantasy Round ${ing1.round.round_number} ingestion & idempotency verified: games=${ing1.gamesCount}, logs=${ing1.logsCount}, reRunFetchedBoxes=${ing2.fetchedBoxCount} (${ing1.provider}, ${ing1.latencyMs}ms)`,
  );

  // 4. Round Payload verification
  const payload = await buildFantasyRoundPayload(0, { repo });
  assert.equal(payload.team_schedule.length, 30, "Expected 30 NBA team schedules");
  assert.ok(payload.players.length >= 200, `Expected >=200 active players, got ${payload.players.length}`);
  for (const p of payload.players) {
    assert.ok(Number.isFinite(p.fpts_yahoo) && Number.isFinite(p.fpts_espn) && Number.isFinite(p.fpts_sleeper));
    assert.ok(Number.isFinite(p.nine_cat_value));
    assert.ok(Number.isFinite(p.fpg_yahoo) && Number.isFinite(p.fpm_yahoo));
  }
  console.log(
    `[PASS] Round Payload verified: players=${payload.players.length}, completedGames=${payload.completed_games}/${payload.total_games}, top=${payload.players[0].player_name} (${payload.players[0].fpts_yahoo} FPTS)`,
  );

  // 5. Season Average Ingestion & Payload Verification
  const seasonIng = await ingestFantasySeason(repo);
  assert.ok(seasonIng.playersCount >= 400, `Expected >=400 season players, got ${seasonIng.playersCount}`);
  const seasonPayload = await buildFantasySeasonPayload({ repo });
  assert.ok(seasonPayload.players.length >= 400, `Expected >=400 season summary players, got ${seasonPayload.players.length}`);
  const curry = seasonPayload.players.find((p) => p.player_name === "Stephen Curry");
  assert.ok(curry, "Expected Stephen Curry in Season Fantasy averages");
  assert.equal(curry.team_id, "GSW");
  assert.ok(curry.fpg_yahoo > 0 && curry.ppg > 0, "Expected positive Curry season Fantasy stats");
  for (const p of seasonPayload.players) {
    assert.ok(Number.isFinite(p.fpg_yahoo) && Number.isFinite(p.fpg_espn) && Number.isFinite(p.fpg_sleeper));
    assert.ok(Number.isFinite(p.nine_cat_value));
  }
  console.log(
    `[PASS] Season Averages verified: total=${seasonPayload.total_players} (healthy=${seasonPayload.active_healthy_count}, out=${seasonPayload.out_count}), Curry=${curry.fpg_yahoo} FP/G (${curry.ppg} PPG, status=${curry.injury_status}), top=${seasonPayload.players[0].player_name} (${seasonPayload.players[0].fpg_yahoo} FP/G)`,
  );
  console.log("=== GATE 3 COMPLETE: 100% PASS ===");
}

main().catch((err) => {
  console.error("GATE 3 FAILED:", err);
  process.exit(1);
});
