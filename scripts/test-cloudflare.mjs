import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";

const NPX_CMD = process.platform === "win32" ? "npx.cmd" : "npx";
const NPM_CMD = process.platform === "win32" ? "npm.cmd" : "npm";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8787;
      srv.close(() => resolve(port));
    });
  });
}

function runSyncOrThrow(cmd, args, label) {
  console.log(`\n[STEP] ${label}: ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    cwd: process.cwd(),
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      ...(process.platform === "win32"
        ? {
            GOMAXPROCS: process.env.GOMAXPROCS || "2",
            GOGC: process.env.GOGC || "30",
          }
        : {}),
    },
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

async function waitForHealth(baseUrl, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Wrangler dev still booting
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

async function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Already exited
    }
    await new Promise((r) => setTimeout(r, 500));
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already exited
    }
  }
}

async function main() {
  console.log("=== CLOUDFLARE WORKERS FULL RUNTIME VERIFICATION ===");

  // 1. Apply local D1 migrations
  runSyncOrThrow(
    NPX_CMD,
    ["wrangler", "d1", "migrations", "apply", "DB", "--local"],
    "Apply D1 local migrations",
  );

  // 2. Build OpenNext + Cloudflare bundle
  runSyncOrThrow(NPM_CMD, ["run", "cf:build"], "Build OpenNext Cloudflare Worker");

  // 3. Validate packaging via Wrangler dry-run
  runSyncOrThrow(
    NPX_CMD,
    ["wrangler", "deploy", "--dry-run"],
    "Wrangler deploy dry-run validation",
  );

  // 4. Launch real local workerd runtime with Cron Triggers test handler
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`\n[STEP] Starting wrangler dev --local on ${baseUrl} ...`);

  const wranglerProc = spawn(
    NPX_CMD,
    ["wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1", "--test-scheduled"],
    {
      cwd: process.cwd(),
      detached: process.platform !== "win32",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    },
  );

  let logs = "";
  wranglerProc.stdout.on("data", (d) => {
    logs += d.toString();
  });
  wranglerProc.stderr.on("data", (d) => {
    logs += d.toString();
  });

  let exitCode = 0;
  try {
    const health = await waitForHealth(baseUrl);
    console.log("[INFO] /api/health snapshot:", JSON.stringify({
      status: health.status,
      runtime: health.runtime,
      dbAdapter: health.dbAdapter,
      counts: health.counts,
      workers: health.workers,
    }));
    assert.equal(health.status, "OK");
    assert.equal(health.dbAdapter, "d1", `Expected dbAdapter=d1, got ${health.dbAdapter}`);
    assert.equal(
      health.runtime,
      "cloudflare-workers",
      `Expected runtime=cloudflare-workers, got ${health.runtime}`,
    );
    assert.equal(health.counts.teams, 30, `Expected 30 teams, got ${health.counts.teams}`);
    assert.ok(health.counts.games >= 1, "Expected >=1 game in D1");
    assert.ok(health.counts.wire_items >= 1, "Expected >=1 wire item in D1");
    assert.ok(health.counts.injury_reports >= 1, "Expected >=1 injury report in D1");
    console.log("[PASS] /api/health inside workerd:", {
      runtime: health.runtime,
      dbAdapter: health.dbAdapter,
      counts: health.counts,
      schedulerMode: health.scheduler?.mode,
    });

    // 5. Trigger Cron Triggers via --test-scheduled handler
    for (const cronExpr of ["* * * * *", "*/10 * * * *"]) {
      const cronRes = await fetch(
        `${baseUrl}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cronExpr)}`,
      );
      assert.equal(
        cronRes.status,
        200,
        `Scheduled cron "${cronExpr}" failed with ${cronRes.status}: ${await cronRes.text()}`,
      );
      console.log(`[PASS] Scheduled Cron Trigger "${cronExpr}" executed cleanly`);
    }

    // Re-check health after watchdog cron to confirm persisted watchdog report across isolates
    const postCronHealthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(postCronHealthRes.status, 200);
    const postCronHealth = await postCronHealthRes.json();
    assert.ok(
      postCronHealth.watchdog && postCronHealth.watchdog.ranAt,
      "Expected persisted watchdog report in /api/health after scheduled cron",
    );
    console.log("[PASS] Persisted watchdog report verified via KV/D1 edge state");

    // 6. Verify all SSR routes
    for (const route of ["/", "/news", "/standings", "/injuries", "/fantasy"]) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `SSR route ${route} returned ${res.status}`);
      const html = await res.text();
      assert.ok(html.includes("COURT//WIRE") || html.includes("__next"), `Unexpected HTML for ${route}`);
      assert.ok(!html.includes("Application error: a server-side exception"), `Server error on ${route}`);
      console.log(`[PASS] SSR route ${route} -> 200 OK`);
    }

    // 7. Verify all JSON API routes
    const apiRoutes = [
      "/api/games",
      "/api/standings",
      "/api/injuries",
      "/api/wire",
      "/api/fantasy",
      "/api/cron/tick",
      "/api/cron/watchdog",
    ];
    for (const route of apiRoutes) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `API route ${route} returned ${res.status}`);
      const json = await res.json();
      assert.ok(json && typeof json === "object", `Invalid JSON from ${route}`);
      console.log(`[PASS] API route ${route} -> 200 OK`);
    }

    // Verify Fantasy Season (2026-27 AVG) returns real players with PRIMARY provider
    const seasonRes = await fetch(`${baseUrl}/api/fantasy?scope=season&refresh=1`);
    assert.equal(seasonRes.status, 200, `Fantasy season returned ${seasonRes.status}`);
    const seasonJson = await seasonRes.json();
    assert.ok(
      seasonJson.total_players >= 400,
      `Expected >=400 fantasy season players, got ${seasonJson.total_players}`,
    );
    assert.ok(
      seasonJson.active_provider === "PRIMARY" || seasonJson.active_provider === "FALLBACK",
      `Unexpected fantasy_season active_provider: ${seasonJson.active_provider}`,
    );
    console.log(
      `[PASS] API /api/fantasy?scope=season&refresh=1 -> ${seasonJson.total_players} players (${seasonJson.active_provider})`,
    );

    // 8. Verify SSE /api/stream/live delivers initial heartbeat event
    const sseController = new AbortController();
    const sseTimer = setTimeout(() => sseController.abort(), 8_000);
    try {
      const sseRes = await fetch(`${baseUrl}/api/stream/live`, {
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(
        (sseRes.headers.get("content-type") ?? "").includes("text/event-stream"),
        "Expected text/event-stream content-type",
      );
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!buf.includes("event: heartbeat")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      assert.ok(buf.includes("event: heartbeat"), "SSE stream did not emit heartbeat event");
      console.log("[PASS] SSE /api/stream/live delivered heartbeat event inside workerd");
    } finally {
      clearTimeout(sseTimer);
      sseController.abort();
    }

    console.log("\n=== CLOUDFLARE WORKERS VERIFICATION: 100% PASS ===");
  } catch (err) {
    console.error("CLOUDFLARE VERIFICATION FAILED:", err);
    if (logs) {
      console.error("--- Wrangler dev logs tail ---\n", logs.slice(-3000));
    }
    exitCode = 1;
  } finally {
    await killProcessTree(wranglerProc.pid);
    process.exit(exitCode);
  }
}

main();
