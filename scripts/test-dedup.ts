import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIsolatedSqliteRepo } from "../src/lib/db";
import { computeScheduleMode } from "../src/lib/orchestrator/scheduler";
import { processRawWireItem } from "../src/lib/wire/processor";

async function main() {
  console.log("=== GATE 2: ADAPTIVE SCHEDULER & SEMANTIC DEDUP TEST ===");

  // 1. Test AdaptiveScheduler state transitions
  const now = new Date("2026-12-04T23:35:00Z");

  const idleEval = computeScheduleMode(
    [
      {
        status: "SCHEDULED",
        start_time_utc: "2026-12-05T03:00:00Z",
        updated_at: now.toISOString(),
        game_date: "2026-12-04",
      },
    ],
    now,
  );
  assert.equal(idleEval.mode, "IDLE_WINDOW");
  assert.equal(idleEval.scoreboardIntervalMs, 30 * 60_000);
  assert.equal(idleEval.wireIntervalMs, 2 * 60_000);

  const warmupEval = computeScheduleMode(
    [
      {
        status: "SCHEDULED",
        start_time_utc: "2026-12-04T23:55:00Z", // 20 mins ahead
        updated_at: now.toISOString(),
        game_date: "2026-12-04",
      },
    ],
    now,
  );
  assert.equal(warmupEval.mode, "PREGAME_WARMUP");
  assert.equal(warmupEval.scoreboardIntervalMs, 60_000);

  const liveEval = computeScheduleMode(
    [
      {
        status: "LIVE",
        start_time_utc: "2026-12-04T22:00:00Z",
        updated_at: now.toISOString(),
        game_date: "2026-12-04",
      },
    ],
    now,
  );
  assert.equal(liveEval.mode, "LIVE_WINDOW");
  assert.equal(liveEval.scoreboardIntervalMs, 15_000);
  assert.equal(liveEval.wireIntervalMs, 60_000);

  const cooldownEval = computeScheduleMode(
    [
      {
        status: "FINAL",
        start_time_utc: "2026-12-04T20:00:00Z",
        updated_at: new Date(now.getTime() - 10 * 60_000).toISOString(),
        game_date: "2026-12-04",
      },
    ],
    now,
  );
  assert.equal(cooldownEval.mode, "COOLDOWN_FINAL");
  console.log("[PASS] AdaptiveScheduler state machine transitions (IDLE -> PREGAME -> LIVE 15s -> COOLDOWN)");

  // 2. Test Semantic Deduplication in isolated SQLite DB (6 reports -> 1 row with corroborating_count = 6)
  const tmpDb = path.join(os.tmpdir(), `courtwire-dedup-test-${Date.now()}.db`);
  const testRepo = createIsolatedSqliteRepo(tmpDb);

  try {
    const tradeReports = [
      {
        source: "Shams Charania",
        text: "Golden State Warriors and Brooklyn Nets are engaged in active trade talks around a package with a Pick Swap.",
      },
      {
        source: "Marc Stein",
        text: "Sources: GSW and BKN discussing a deal involving draft compensation and First Apron salary matching.",
      },
      {
        source: "Chris Haynes",
        text: "Warriors and Nets trade discussions continue as both front offices explore a multi-player deal.",
      },
      {
        source: "Bobby Marks",
        text: "Salary cap check: Golden State Warriors pursuing trade with Brooklyn Nets under Second Apron rules.",
      },
      {
        source: "ESPN NBA",
        text: "League intel confirms GSW and BKN engaged in trade talks ahead of the deadline.",
      },
      {
        source: "RealGM",
        text: "Report: Nets and Warriors discussing a trade framework involving future picks.",
      },
    ];

    for (const r of tradeReports) {
      await processRawWireItem(r.text, r.source, {
        eventDate: "2026-12-04",
        forceRuleBased: true,
        repo: testRepo,
      });
    }

    // Re-submit duplicate source to ensure idempotency doesn't inflate count past 6
    await processRawWireItem(tradeReports[0].text, "Shams Charania", {
      eventDate: "2026-12-04",
      forceRuleBased: true,
      repo: testRepo,
    });

    const tradeItems = await testRepo.getWireItems({ category: "TRADE" });
    assert.equal(tradeItems.length, 1, `Expected exactly 1 TRADE row, got ${tradeItems.length}`);
    assert.equal(
      tradeItems[0].corroborating_count,
      6,
      `Expected corroborating_count=6, got ${tradeItems[0].corroborating_count}`,
    );
    assert.equal(tradeItems[0].corroborating_sources.length, 6);
    console.log(
      `[PASS] Trade deduplication: 6 distinct reports -> 1 DB record (corroborating_count=${tradeItems[0].corroborating_count})`,
    );

    const injuryReports = [
      {
        source: "Shams Charania",
        text: "Luka Doncic is listed as questionable with a left wrist sprain and will be a Game-Time Decision tonight.",
      },
      {
        source: "Marc Stein",
        text: "Mavericks star Luka Doncic (wrist) officially GTD ahead of tonight's tipoff.",
      },
      {
        source: "Chris Haynes",
        text: "Luka Doncic dealing with wrist soreness, status questionable for Dallas tonight.",
      },
      {
        source: "ESPN NBA",
        text: "Injury update: Luka Doncic questionable (wrist), expected to test it pregame before decision.",
      },
      {
        source: "Bobby Marks",
        text: "DAL guard Luka Doncic remains a game-time decision due to wrist injury.",
      },
      {
        source: "RealGM",
        text: "Report: Luka Doncic (wrist) still GTD for tonight's matchup.",
      },
    ];

    for (const r of injuryReports) {
      await processRawWireItem(r.text, r.source, {
        eventDate: "2026-12-04",
        forceRuleBased: true,
        repo: testRepo,
      });
    }

    const injuryItems = await testRepo.getWireItems({ category: "INJURY" });
    assert.equal(injuryItems.length, 1, `Expected exactly 1 INJURY row, got ${injuryItems.length}`);
    assert.equal(
      injuryItems[0].corroborating_count,
      6,
      `Expected corroborating_count=6, got ${injuryItems[0].corroborating_count}`,
    );
    assert.equal(injuryItems[0].corroborating_sources.length, 6);
    console.log(
      `[PASS] Injury deduplication: 6 distinct reports -> 1 DB record (corroborating_count=${injuryItems[0].corroborating_count})`,
    );

    const stats = await testRepo.getDbStats();
    assert.equal(stats.wire_items, 2, `Expected 2 total wire rows, got ${stats.wire_items}`);
    console.log("=== GATE 2 COMPLETE: 100% PASS ===");
  } finally {
    testRepo.close();
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
    if (fs.existsSync(`${tmpDb}-wal`)) fs.unlinkSync(`${tmpDb}-wal`);
    if (fs.existsSync(`${tmpDb}-shm`)) fs.unlinkSync(`${tmpDb}-shm`);
  }
}

main().catch((err) => {
  console.error("GATE 2 FAILED:", err);
  process.exit(1);
});
