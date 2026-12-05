import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

let PORT = 3100;
let BASE_URL = `http://127.0.0.1:${PORT}`;
const SCRATCH_DIR = path.join(os.tmpdir(), "court-wire-e2e");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 3100;
      srv.close(() => resolve(port));
    });
  });
}

function resolveChromiumPath() {
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  }

  if (process.platform === "win32") {
    const winCandidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const c of winCandidates) {
      if (fs.existsSync(c)) return c;
    }
    const localPlaywright = path.join(process.env.LOCALAPPDATA || "", "ms-playwright");
    if (fs.existsSync(localPlaywright)) {
      const dirs = fs
        .readdirSync(localPlaywright)
        .filter((d) => d.startsWith("chromium-"))
        .sort();
      for (const d of dirs) {
        const candidate = path.join(localPlaywright, d, "chrome-win64", "chrome.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  const exact = "/opt/ms-playwright/chromium-1255/chrome-linux64/chrome";
  if (fs.existsSync(exact)) return exact;

  if (fs.existsSync("/opt/ms-playwright")) {
    const dirs = fs
      .readdirSync("/opt/ms-playwright")
      .filter((d) => d.startsWith("chromium-"))
      .sort();
    for (const d of dirs) {
      const candidate = path.join("/opt/ms-playwright", d, "chrome-linux64", "chrome");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const sysChrome = "/usr/bin/google-chrome";
  if (fs.existsSync(sysChrome)) return sysChrome;
  throw new Error("No Chromium/Chrome/Edge executable found for Playwright E2E");
}

async function waitForHealth(timeoutMs = 35_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${BASE_URL}/api/health`);
}

async function runViewportChecks(browser, viewport, label) {
  console.log(`\n--- Testing viewport ${label} (${viewport.width}x${viewport.height}) ---`);
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  // 1. Load Main Terminal `/`
  await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });

  // Check zero horizontal document overflow
  const overflowHome = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowHome <= 1, `[${label}] Home horizontal overflow: ${overflowHome}px`);

  // Assert core sections visible on Matchup (Insider Wire moved to dedicated /news tab)
  await page.locator('[data-testid="matchup-away-score"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="matchup-home-score"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="boxscore-scroll-container"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="nav-link-news"]').waitFor({ state: "visible" });
  assert.equal(
    await page.locator('[data-testid="insider-wire-panel"]').count(),
    0,
    `[${label}] Insider Wire panel should not render on Matchup /`,
  );

  // Assert 12 stat columns + PLAYER sticky column = 13 th cells
  const thCount = await page.locator('[data-testid="boxscore-scroll-container"] thead th').count();
  assert.equal(thCount, 13, `[${label}] Expected 13 BoxScore columns (PLAYER + 12 stats), got ${thCount}`);

  // 2. Test Box Score Horizontal Scroll
  const scrollInfo = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="boxscore-scroll-container"]');
    if (!el) return null;
    const canScroll = el.scrollWidth > el.clientWidth;
    if (canScroll) {
      el.scrollLeft = 140;
    }
    return {
      canScroll,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    };
  });
  assert.ok(scrollInfo, `[${label}] Missing boxscore scroll container`);
  if (scrollInfo.canScroll) {
    assert.ok(scrollInfo.scrollLeft > 0, `[${label}] BoxScore failed to scroll horizontally`);
  }
  console.log(`[PASS][${label}] BoxScore 13 cols & scroll container:`, scrollInfo);

  // 3. Test Player Slide-Over Drawer (open -> verify -> Escape close -> reopen -> Close button)
  const firstPlayerRow = page.locator('[data-testid^="boxscore-row-"]').first();
  await firstPlayerRow.click();
  const drawer = page.locator('[data-testid="player-drawer"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByText("SEASON AVERAGES").waitFor({ state: "visible", timeout: 10_000 });
  const contractPolicyText = await drawer
    .locator('[data-testid="contract-sync-policy"]')
    .innerText();
  const seasonAvgPolicyText = await drawer
    .locator('[data-testid="season-avg-sync-policy"]')
    .innerText();
  assert.ok(
    contractPolicyText.includes("TRANSFER WINDOW"),
    `[${label}] Missing transfer window policy note: ${contractPolicyText}`,
  );
  assert.ok(
    seasonAvgPolicyText.includes("POST-GAME"),
    `[${label}] Missing post-game policy note: ${seasonAvgPolicyText}`,
  );
  const drawerText = await drawer.innerText();
  assert.ok(
    drawerText.includes("CONTRACT") && drawerText.includes("SEASON AVERAGES"),
    `[${label}] Player drawer missing contract/averages`,
  );

  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });

  await firstPlayerRow.click();
  await drawer.waitFor({ state: "visible" });
  await page.locator('[data-testid="player-drawer-close"]').click();
  await drawer.waitFor({ state: "hidden" });
  console.log(`[PASS][${label}] PlayerDrawer open, Escape close, and Close button verified`);

  // 4. Test Realtime SSE Stream Update WITHOUT page reload + Scroll Preservation
  await page.waitForTimeout(700); // Ensure EventSource is subscribed & received initial heartbeat
  const selectedTickerTestId = await page
    .locator('[data-testid^="ticker-game-"].border-\\[\\#3B82F6\\]')
    .first()
    .getAttribute("data-testid");
  const activeGameId = selectedTickerTestId?.replace("ticker-game-", "") ?? undefined;

  const awayBefore = (await page.locator('[data-testid="matchup-away-score"]').innerText()).trim();
  const homeBefore = (await page.locator('[data-testid="matchup-home-score"]').innerText()).trim();
  const scrollBefore = await page.evaluate(
    () => document.querySelector('[data-testid="boxscore-scroll-container"]')?.scrollLeft ?? 0,
  );

  // Trigger deterministic replay steps via API (no page reload!)
  const step1 = await fetch(`${BASE_URL}/api/replay/step`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gameId: activeGameId }),
  });
  assert.equal(step1.status, 200);
  const step1Json = await step1.json();

  await page.waitForFunction(
    ({ expectedAway, expectedHome }) => {
      const a = document.querySelector('[data-testid="matchup-away-score"]')?.textContent?.trim();
      const h = document.querySelector('[data-testid="matchup-home-score"]')?.textContent?.trim();
      return a === String(expectedAway) && h === String(expectedHome);
    },
    { expectedAway: step1Json.awayScore, expectedHome: step1Json.homeScore },
    { timeout: 5000 },
  );

  const step2 = await fetch(`${BASE_URL}/api/replay/step`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gameId: activeGameId }),
  });
  assert.equal(step2.status, 200);
  const step2Json = await step2.json();

  await page.waitForFunction(
    ({ expectedAway, expectedHome }) => {
      const a = document.querySelector('[data-testid="matchup-away-score"]')?.textContent?.trim();
      const h = document.querySelector('[data-testid="matchup-home-score"]')?.textContent?.trim();
      return a === String(expectedAway) && h === String(expectedHome);
    },
    { expectedAway: step2Json.awayScore, expectedHome: step2Json.homeScore },
    { timeout: 5000 },
  );

  const awayAfter = (await page.locator('[data-testid="matchup-away-score"]').innerText()).trim();
  const homeAfter = (await page.locator('[data-testid="matchup-home-score"]').innerText()).trim();
  assert.ok(
    awayAfter !== awayBefore || homeAfter !== homeBefore,
    `[${label}] Expected score to update on DOM via SSE (${awayBefore}-${homeBefore} -> ${awayAfter}-${homeAfter})`,
  );

  // Verify CLUTCH badge and flash-update class appeared
  await page.locator('[data-testid="matchup-clutch-badge"]').waitFor({ state: "visible" });
  const flashCount = await page.locator(".flash-update").count();
  assert.ok(flashCount > 0, `[${label}] Expected .flash-update elements after live score/stat delta`);

  // Verify Box Score scrollLeft remained preserved!
  const scrollAfter = await page.evaluate(
    () => document.querySelector('[data-testid="boxscore-scroll-container"]')?.scrollLeft ?? 0,
  );
  assert.equal(
    scrollAfter,
    scrollBefore,
    `[${label}] BoxScore scrollLeft reset during SSE update (${scrollBefore} -> ${scrollAfter})`,
  );

  // Capture verification screenshot during active live/clutch state
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SCRATCH_DIR, `courtwire-${label.toLowerCase()}.png`),
    fullPage: false,
  });

  // Stop replay cleanly
  const stopRes = await fetch(`${BASE_URL}/api/replay/stop`, { method: "POST" });
  assert.equal(stopRes.status, 200);
  await page.waitForTimeout(250);
  console.log(
    `[PASS][${label}] Realtime SSE DOM update (${awayBefore}-${homeBefore} -> ${awayAfter}-${homeAfter}), flashCount=${flashCount}, scrollLeft preserved=${scrollAfter}`,
  );

  // 5. Test dedicated /news tab (navigation, filters, team/source/sort, timeframe, layout, search)
  await page.locator('[data-testid="nav-link-news"]').click();
  await page.waitForURL("**/news");
  await page.waitForLoadState("networkidle");

  const overflowNews = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowNews <= 1, `[${label}] News horizontal overflow: ${overflowNews}px`);

  await page.locator('[data-testid="insider-wire-panel"]').waitFor({ state: "visible" });
  const initialWireCount = await page.locator('[data-testid="wire-item-card"]').count();
  assert.ok(initialWireCount > 0, `[${label}] Expected wire items on /news page`);

  const wireSourceLinkCount = await page.locator('[data-testid="wire-source-link"]').count();
  assert.ok(wireSourceLinkCount > 0, `[${label}] Expected clickable wire source links on /news`);
  const firstWireHref = await page.locator('[data-testid="wire-source-link"]').first().getAttribute("href");
  const firstWireTarget = await page.locator('[data-testid="wire-source-link"]').first().getAttribute("target");
  assert.ok(firstWireHref && firstWireHref.startsWith("https://"), `[${label}] Invalid wire link href: ${firstWireHref}`);
  assert.equal(firstWireTarget, "_blank");

  await page.locator('[data-testid="wire-filter-TRADE"]').click();
  await page.locator('[data-testid="wire-filter-ALL"]').click();

  await page.locator('[data-testid="news-team-select"]').selectOption("LAL");
  await page.locator('[data-testid="news-team-select"]').selectOption("ALL");

  const firstSourceOption = await page
    .locator('[data-testid="news-source-select"] option')
    .nth(1)
    .getAttribute("value");
  if (firstSourceOption) {
    await page.locator('[data-testid="news-source-select"]').selectOption(firstSourceOption);
    await page.locator('[data-testid="news-source-select"]').selectOption("ALL");
  }

  await page.locator('[data-testid="news-sort-select"]').selectOption("sources");
  await page.locator('[data-testid="news-sort-select"]').selectOption("newest");

  await page.locator('[data-testid="news-timeframe-24H"]').click();
  await page.locator('[data-testid="news-timeframe-ALL"]').click();

  await page.locator('[data-testid="news-layout-list"]').click();
  await page.locator('[data-testid="news-layout-grid"]').click();

  await page.locator('[data-testid="wire-search-input"]').fill("zzzz_nonexistent_term");
  assert.equal(await page.locator('[data-testid="wire-item-card"]').count(), 0);
  await page.locator('[data-testid="news-reset-filters"]').click();
  assert.equal(await page.locator('[data-testid="wire-item-card"]').count(), initialWireCount);
  console.log(`[PASS][${label}] Dedicated /news tab verified (${initialWireCount} items, ${wireSourceLinkCount} links, filters & layout OK)`);

  // 6. Test /standings page
  await page.goto(`${BASE_URL}/standings`, { waitUntil: "networkidle" });
  const overflowStandings = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowStandings <= 1, `[${label}] Standings horizontal overflow: ${overflowStandings}px`);
  await page.locator('[data-testid="standings-conf-east"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="standings-conf-west"]').waitFor({ state: "visible" });
  const playinDividers = await page.locator('[data-testid="playin-divider-top"]').count();
  assert.equal(playinDividers, 2, `[${label}] Expected 2 Play-In divider rows (East & West)`);
  console.log(`[PASS][${label}] Standings page verified (East/West + Play-In cutoffs)`);

  // 7. Test /injuries page
  await page.goto(`${BASE_URL}/injuries`, { waitUntil: "networkidle" });
  const overflowInj = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowInj <= 1, `[${label}] Injuries horizontal overflow: ${overflowInj}px`);
  const injRowsBefore = await page.locator('[data-testid="injury-table-row"]').count();
  assert.ok(injRowsBefore > 0, `[${label}] Expected injury rows on /injuries`);
  const injSourceLinkCount = await page.locator('[data-testid="injury-source-link"]').count();
  assert.ok(injSourceLinkCount > 0, `[${label}] Expected clickable injury source links`);
  const firstInjHref = await page.locator('[data-testid="injury-source-link"]').first().getAttribute("href");
  assert.ok(firstInjHref && firstInjHref.startsWith("https://"), `[${label}] Invalid injury link href: ${firstInjHref}`);
  await page.locator('[data-testid="injury-status-OUT"]').click();
  const outRows = await page.locator('[data-testid="injury-table-row"]').count();
  assert.ok(outRows > 0 && outRows <= injRowsBefore);
  await page.locator('[data-testid="injury-status-ALL"]').click();
  console.log(`[PASS][${label}] Injuries page verified (${injRowsBefore} rows, ${injSourceLinkCount} source links, status filter OK)`);

  // 8. Test /fantasy page (formats, lineup pin, game logs, live replay flash, schedule, previous round)
  await page.goto(`${BASE_URL}/fantasy`, { waitUntil: "networkidle" });
  const overflowFantasy = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowFantasy <= 1, `[${label}] Fantasy horizontal overflow: ${overflowFantasy}px`);

  const fantasyRows = await page.locator('[data-testid="fantasy-player-row"]').count();
  assert.ok(fantasyRows >= 50, `[${label}] Expected >=50 Fantasy player rows, got ${fantasyRows}`);

  const fantasyBodyText = await page.locator('[data-testid="fantasy-table"]').innerText();
  assert.ok(!/\bNaN\b/.test(fantasyBodyText), `[${label}] Found NaN inside Fantasy table`);

  await page.locator('[data-testid="fantasy-format-espn"]').click();
  await page.locator('[data-testid="fantasy-format-nine_cat"]').click();
  await page.locator('[data-testid="fantasy-format-yahoo"]').click();

  await page.locator('[data-testid="fantasy-pin-btn"]').first().click();
  const lineupTotalText = await page.locator('[data-testid="fantasy-lineup-total"]').innerText();
  assert.ok(/[1-9]\d*(?:\.\d+)?\s*FPTS/.test(lineupTotalText), `[${label}] Expected non-zero lineup total, got ${lineupTotalText}`);

  await page.locator('[data-testid="fantasy-player-row"]').first().click();
  await page.locator('[data-testid="fantasy-game-log-panel"]').waitFor({ state: "visible" });

  // Verify live SSE replay step updates Fantasy cleanly
  const fReplayRes = await fetch(`${BASE_URL}/api/replay/step`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gameId: activeGameId }),
  });
  assert.equal(fReplayRes.status, 200);
  await page.waitForTimeout(300);
  await fetch(`${BASE_URL}/api/replay/stop`, { method: "POST" });

  await page.locator('[data-testid="fantasy-tab-schedule"]').click();
  await page.locator('[data-testid="fantasy-schedule-view"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="fantasy-tab-leaderboard"]').click();

  await page.locator('[data-testid="fantasy-round--1"]').click();
  await page.waitForTimeout(400);
  const prevRoundRows = await page.locator('[data-testid="fantasy-player-row"]').count();
  assert.ok(prevRoundRows >= 50, `[${label}] Expected >=50 rows in previous round, got ${prevRoundRows}`);
  await page.locator('[data-testid="fantasy-round-0"]').click();

  // Verify Season Averages mode (all 490+ NBA players including injured stars like Stephen Curry)
  await page.locator('[data-testid="fantasy-scope-season"]').click();
  await page.locator('[data-testid="fantasy-season-table"]').waitFor({ state: "visible" });
  const seasonRows = await page.locator('[data-testid="fantasy-season-row"]').count();
  assert.ok(seasonRows >= 400, `[${label}] Expected >=400 Season Fantasy rows, got ${seasonRows}`);
  const overflowSeason = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflowSeason <= 1, `[${label}] Season Fantasy horizontal overflow: ${overflowSeason}px`);
  const seasonText = await page.locator('[data-testid="fantasy-season-table"]').innerText();
  assert.ok(!/\bNaN\b/.test(seasonText), `[${label}] Found NaN inside Season Fantasy table`);

  await page.locator('[data-testid="fantasy-search-input"]').fill("Curry");
  await page.waitForTimeout(150);
  const curryMatchText = await page.locator('[data-testid="fantasy-season-table"]').innerText();
  assert.ok(
    curryMatchText.includes("Stephen Curry") && curryMatchText.includes("GSW"),
    `[${label}] Expected Stephen Curry (GSW) in Season Fantasy search`,
  );
  await page.locator('[data-testid="fantasy-search-input"]').fill("");

  await page.locator('[data-testid="fantasy-format-espn"]').click();
  await page.locator('[data-testid="fantasy-format-nine_cat"]').click();
  await page.locator('[data-testid="fantasy-format-yahoo"]').click();
  await page.locator('[data-testid="fantasy-season-mingp"]').selectOption("10");
  const minGp10Count = await page.locator('[data-testid="fantasy-season-row"]').count();
  assert.ok(minGp10Count > 50 && minGp10Count <= seasonRows, `[${label}] Unexpected Min GP=10 count: ${minGp10Count}`);
  await page.locator('[data-testid="fantasy-season-mingp"]').selectOption("0");

  await page.locator('[data-testid="fantasy-season-row"]').first().click();
  await page.locator('[data-testid="fantasy-season-detail-panel"]').waitFor({ state: "visible" });
  await page.locator('[data-testid="fantasy-scope-round"]').click();

  console.log(`[PASS][${label}] Fantasy Dual-Mode verified (Round=${fantasyRows}, PrevRound=${prevRoundRows}, Season=${seasonRows}, Curry+formats+minGP+details OK)`);

  assert.equal(
    consoleErrors.length,
    0,
    `[${label}] Console errors detected:\n${consoleErrors.join("\n")}`,
  );
  assert.equal(
    pageErrors.length,
    0,
    `[${label}] Uncaught page errors detected:\n${pageErrors.join("\n")}`,
  );
  console.log(`[PASS][${label}] 0 console errors, 0 page errors, 0 horizontal overflow`);

  await context.close();
}

async function main() {
  console.log("=== GATE 4 & 5: PLAYWRIGHT E2E + HEALTH/WATCHDOG VERIFICATION ===");
  PORT = await getFreePort();
  BASE_URL = `http://127.0.0.1:${PORT}`;
  const executablePath = resolveChromiumPath();
  console.log("Using Chromium:", executablePath, "| Port:", PORT);

  const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  const server = spawn(process.execPath, [nextBin, "start", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: process.cwd(),
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "production" },
  });

  let serverLogs = "";
  server.stdout.on("data", (d) => {
    serverLogs += d.toString();
  });
  server.stderr.on("data", (d) => {
    serverLogs += d.toString();
  });

  let browser;
  let exitCode = 0;
  try {
    const health = await waitForHealth();
    assert.equal(health.status, "OK");
    assert.equal(health.counts.teams, 30);
    assert.ok(health.counts.games >= 1);
    assert.ok(health.counts.injury_reports >= 1);
    assert.ok(health.counts.wire_items >= 1);
    const workerNames = health.workers.map((w) => w.worker_name);
    for (const reqWorker of ["scoreboard", "boxscore", "injuries_pdf", "insider_wire"]) {
      assert.ok(workerNames.includes(reqWorker), `Missing health worker: ${reqWorker}`);
    }
    assert.equal(
      health.telemetryPolicy?.contracts?.mode,
      "TRANSFER_WINDOW_ONLY",
      "Expected health.telemetryPolicy.contracts.mode === TRANSFER_WINDOW_ONLY",
    );
    assert.equal(
      health.telemetryPolicy?.seasonAverages?.mode,
      "POST_GAME_FINAL_ONLY",
      "Expected health.telemetryPolicy.seasonAverages.mode === POST_GAME_FINAL_ONLY",
    );
    console.log("[PASS] /api/health verified:", {
      adapter: health.dbAdapter,
      avgLatencyMs: health.avgLatencyMs,
      counts: health.counts,
    });

    const watchdogRes = await fetch(`${BASE_URL}/api/cron/watchdog`);
    assert.equal(watchdogRes.status, 200);
    const watchdogJson = await watchdogRes.json();
    assert.equal(watchdogJson.ok, true);
    assert.ok(Array.isArray(watchdogJson.actions) && watchdogJson.actions.length >= 4);
    console.log(
      "[PASS] /api/cron/watchdog verified:",
      watchdogJson.actions.map((a) => `${a.worker_name}:${a.action}`).join(", "),
    );

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    await runViewportChecks(browser, { width: 1440, height: 900 }, "Desktop");
    await runViewportChecks(browser, { width: 390, height: 844 }, "Mobile");

    console.log("\n=== GATE 4 & 5 E2E COMPLETE: 100% PASS ===");
  } catch (err) {
    console.error("E2E FAILED:", err);
    if (serverLogs) {
      console.error("--- Server logs tail ---\n", serverLogs.slice(-2000));
    }
    exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => null);
    if (server.pid) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        try {
          process.kill(-server.pid, "SIGTERM");
        } catch {
          // Already exited
        }
        await new Promise((r) => setTimeout(r, 400));
        try {
          process.kill(-server.pid, "SIGKILL");
        } catch {
          // Already exited
        }
      }
    }
    process.exit(exitCode);
  }
}

main();
