import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const NPX_CMD = process.platform === "win32" ? "npx.cmd" : "npx";
const NPM_CMD = process.platform === "win32" ? "npm.cmd" : "npm";
const WRANGLER_PATH = path.join(process.cwd(), "wrangler.jsonc");
const PLACEHOLDER_D1_ID = "00000000-0000-0000-0000-000000000000";
const PLACEHOLDER_KV_ID = "00000000000000000000000000000000";

function run(cmd, args, { capture = false, allowFailure = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: process.cwd(),
    stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    encoding: "utf8",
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
  if (res.status !== 0 && !allowFailure) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}): ${res.stderr || ""}`);
  }
  return res;
}

function main() {
  console.log("=== COURT//WIRE CLOUDFLARE AUTONOMOUS PROVISION & DEPLOY ===");

  // 1. Verify Wrangler authentication
  const whoami = run(NPX_CMD, ["wrangler", "whoami"], { capture: true, allowFailure: true });
  if (whoami.status !== 0) {
    console.error("Not authenticated with Cloudflare. Run `npx wrangler login` or set CLOUDFLARE_API_TOKEN.");
    process.exit(1);
  }
  console.log("[OK] Authenticated with Cloudflare");

  let wranglerRaw = fs.readFileSync(WRANGLER_PATH, "utf8");

  // 2. Provision D1 database if placeholder UUID is present
  if (wranglerRaw.includes(PLACEHOLDER_D1_ID)) {
    console.log("[STEP] Creating or resolving D1 database `court-wire-db`...");
    const listRes = run(NPX_CMD, ["wrangler", "d1", "list", "--json"], { capture: true });
    const dbs = JSON.parse(listRes.stdout || "[]");
    let db = dbs.find((d) => d.name === "court-wire-db");
    if (!db) {
      run(NPX_CMD, ["wrangler", "d1", "create", "court-wire-db"]);
      const after = JSON.parse(run(NPX_CMD, ["wrangler", "d1", "list", "--json"], { capture: true }).stdout || "[]");
      db = after.find((d) => d.name === "court-wire-db");
    }
    if (!db?.uuid) {
      throw new Error("Could not resolve D1 database UUID for court-wire-db");
    }
    wranglerRaw = wranglerRaw.replace(PLACEHOLDER_D1_ID, db.uuid);
    console.log(`[OK] Bound D1 court-wire-db (${db.uuid})`);
  }

  // 3. Provision KV namespace if placeholder ID is present
  if (wranglerRaw.includes(PLACEHOLDER_KV_ID)) {
    console.log("[STEP] Creating or resolving KV namespace `court-wire-cache`...");
    const listRes = run(NPX_CMD, ["wrangler", "kv", "namespace", "list"], { capture: true });
    const kvs = JSON.parse(listRes.stdout || "[]");
    let kv = kvs.find((k) => k.title === "court-wire-cache" || k.title?.endsWith("-CACHE"));
    if (!kv) {
      run(NPX_CMD, ["wrangler", "kv", "namespace", "create", "CACHE"]);
      const after = JSON.parse(
        run(NPX_CMD, ["wrangler", "kv", "namespace", "list"], { capture: true }).stdout || "[]",
      );
      kv = after.find((k) => k.title?.endsWith("-CACHE") || k.title === "CACHE");
    }
    if (!kv?.id) {
      throw new Error("Could not resolve KV namespace ID for CACHE");
    }
    wranglerRaw = wranglerRaw.replace(PLACEHOLDER_KV_ID, kv.id);
    console.log(`[OK] Bound KV CACHE (${kv.id})`);
  }

  fs.writeFileSync(WRANGLER_PATH, wranglerRaw, "utf8");

  // 4. Regenerate types, apply remote migrations, build & deploy
  run(NPM_CMD, ["run", "cf:typegen"]);
  run(NPM_CMD, ["run", "cf:migrate:remote"]);
  run(NPM_CMD, ["run", "cf:deploy"]);

  console.log("\n=== COURT//WIRE DEPLOYED TO CLOUDFLARE WORKERS ===");
}

main();
