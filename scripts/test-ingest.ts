import assert from "node:assert/strict";
import { getRepo } from "../src/lib/db";
import { ingestStandings } from "../src/lib/ingest/standings";
import { ingestScoreboard } from "../src/lib/ingest/scoreboard";
import { enrichPlayerProfile, ingestGameBoxScore } from "../src/lib/ingest/boxscore";
import { ingestInjuries } from "../src/lib/ingest/injuries-pdf";
import { ingestInsiderWire } from "../src/lib/ingest/insider-wire";
import { computeIsClutch, computeTrueShootingPct } from "../src/lib/ingest/stats";

async function main() {
  console.log("=== GATE 1: LIVE DATA INGESTION & SCHEMA TEST ===");

  // 1. Unit assertions for TS% and Clutch formulas
  assert.equal(computeTrueShootingPct(25, 20, 0), 62.5);
  assert.equal(computeTrueShootingPct(19, 18, 4), 48.08);
  assert.equal(computeTrueShootingPct(0, 0, 0), 0);

  assert.equal(computeIsClutch("LIVE", 4, "04:59", 102, 105), true);
  assert.equal(computeIsClutch("LIVE", 4, "05:01", 102, 105), false);
  assert.equal(computeIsClutch("LIVE", 4, "02:00", 90, 105), false);
  assert.equal(computeIsClutch("FINAL", 4, "00:00", 102, 105), false);
  console.log("[PASS] Formula unit assertions (TS% & is_clutch)");

  const repo = getRepo();
  console.log(`Using DB adapter: ${repo.adapterName}`);

  // 2. Standings
  const standings = await ingestStandings(repo);
  assert.ok(standings.teamsUpdated >= 28, `Expected >=28 teams updated, got ${standings.teamsUpdated}`);
  console.log(`[PASS] Standings: ${standings.teamsUpdated} teams (${standings.provider}, ${standings.latencyMs}ms)`);

  // 3. Scoreboard
  const sb = await ingestScoreboard(repo);
  assert.ok(sb.games.length >= 1, "Expected at least 1 game ingested from live scoreboard");
  console.log(`[PASS] Scoreboard: ${sb.games.length} games (${sb.provider}, ${sb.latencyMs}ms)`);

  // 4. BoxScore on both a completed/live game AND a scheduled game (edge case check)
  const scheduledGame = sb.games.find((g) => g.status === "SCHEDULED");
  if (scheduledGame) {
    const emptyBox = await ingestGameBoxScore(scheduledGame, repo);
    assert.ok(Array.isArray(emptyBox.boxScores));
    console.log(`[PASS] Scheduled game (${scheduledGame.away_team_id}@${scheduledGame.home_team_id}) handled cleanly without NaN/crash`);
  }

  const completedOrLiveGame =
    sb.games.find((g) => g.status === "LIVE" || g.status === "HALFTIME") ??
    sb.games.find((g) => g.status === "FINAL");
  assert.ok(completedOrLiveGame, "Expected at least 1 LIVE or FINAL game for boxscore verification");

  const boxResult = await ingestGameBoxScore(completedOrLiveGame, repo);
  assert.ok(boxResult.boxScores.length >= 10, `Expected >=10 boxscore rows, got ${boxResult.boxScores.length}`);

  for (const row of boxResult.boxScores) {
    const numericCols = [
      row.pts,
      row.reb,
      row.ast,
      row.stl,
      row.blk,
      row.tov,
      row.pf,
      row.fgm,
      row.fga,
      row.fg3m,
      row.fg3a,
      row.ftm,
      row.fta,
      row.plus_minus,
      row.ts_pct,
    ];
    for (const v of numericCols) {
      assert.ok(typeof v === "number" && Number.isFinite(v), `Invalid stat number on ${row.player_name}: ${v}`);
    }
    assert.ok(typeof row.minutes === "string" && row.minutes.length > 0);
  }
  const dnpCount = boxResult.boxScores.filter((r) => r.dnp_reason !== null).length;
  const activeCount = boxResult.boxScores.filter((r) => r.dnp_reason === null).length;
  assert.ok(activeCount >= 8, `Expected >=8 active players, got ${activeCount}`);
  console.log(
    `[PASS] BoxScore (${completedOrLiveGame.away_team_id}@${completedOrLiveGame.home_team_id}): ${boxResult.boxScores.length} rows (${activeCount} active, ${dnpCount} DNP), ${boxResult.plays.length} plays, 0 NaN/undefined`,
  );

  // Test real player profile enrichment
  const sampleRow = boxResult.boxScores.find((r) => r.espn_player_id != null);
  if (sampleRow) {
    const p = await repo.getPlayerById(sampleRow.player_id);
    if (p) {
      const enriched = await enrichPlayerProfile(p, repo);
      console.log(
        `[PASS] Player enrichment (${enriched.full_name}): salary=${enriched.contract_summary.salary_current ?? "N/A"}, ppg=${enriched.season_averages.pts ?? "N/A"}`,
      );
    }
  }

  // 5. Injuries PDF + ESPN
  const inj = await ingestInjuries(repo);
  assert.ok(inj.reports.length > 0, "Expected non-empty injury reports");
  const validStatuses = new Set(["OUT", "DOUBTFUL", "QUESTIONABLE", "PROBABLE", "AVAILABLE"]);
  for (const r of inj.reports) {
    assert.ok(validStatuses.has(r.status), `Invalid injury status: ${r.status}`);
    assert.notEqual(r.injury_detail.trim(), "-", `Bare '-' detail on ${r.player_name}`);
    assert.ok(r.injury_detail.trim().length > 3, `Too terse detail on ${r.player_name}`);
  }
  const injWithUrl = inj.reports.filter((r) => r.source_url && r.source_url.startsWith("https://")).length;
  assert.ok(
    injWithUrl >= Math.floor(inj.reports.length * 0.9),
    `Expected >=90% injuries with https source_url, got ${injWithUrl}/${inj.reports.length}`,
  );
  console.log(
    `[PASS] Injuries: officialPDF=${inj.officialCount}, espn=${inj.espnCount}, total stored=${inj.reports.length}, withUrl=${injWithUrl} (${inj.provider}, ${inj.latencyMs}ms)`,
  );

  // 6. Insider Wire
  const wire = await ingestInsiderWire(repo);
  assert.ok(wire.items.length > 0, "Expected non-empty insider wire items");
  const wireWithUrl = wire.items.filter((w) => w.source_url && w.source_url.startsWith("https://")).length;
  assert.ok(
    wireWithUrl >= Math.floor(wire.items.length * 0.85),
    `Expected >=85% wire items with https source_url, got ${wireWithUrl}/${wire.items.length}`,
  );
  console.log(
    `[PASS] Insider Wire: processed=${wire.processed}, created=${wire.created}, deduped=${wire.deduplicated}, total=${wire.items.length}, withUrl=${wireWithUrl}`,
  );

  // 7. Idempotency check: re-run scoreboard + boxscore + injuries and verify counts do not duplicate
  const statsBefore = await repo.getDbStats();
  await ingestScoreboard(repo);
  await ingestGameBoxScore(completedOrLiveGame, repo);
  await ingestInjuries(repo);
  const statsAfter = await repo.getDbStats();

  assert.equal(statsAfter.games, statsBefore.games, "Games count changed on idempotent re-run");
  assert.equal(statsAfter.box_scores, statsBefore.box_scores, "Box scores count changed on idempotent re-run");
  assert.equal(
    statsAfter.injury_reports,
    statsBefore.injury_reports,
    "Injury reports count changed on idempotent re-run",
  );
  console.log("[PASS] Idempotency verified across UPSERT re-runs:", statsAfter);

  const health = await repo.getAllPipelineHealth();
  console.log("Pipeline Health summary:", health.map((h) => `${h.worker_name}:${h.active_provider}(${h.last_latency_ms}ms)`).join(", "));
  console.log("=== GATE 1 COMPLETE: 100% PASS ===");
}

main().catch((err) => {
  console.error("GATE 1 FAILED:", err);
  process.exit(1);
});
