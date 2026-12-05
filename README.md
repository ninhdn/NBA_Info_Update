# COURT//WIRE

Real-time NBA Matchup Center, 12-Column Live Box Score Telemetry, Official NBA Injury PDF Parser, and Corroborated Insider Wire Terminal.

## 1-Command Local Startup (Node.js + SQLite)

```bash
npm install && npm run dev
```

Open `http://localhost:3000`. Without external configuration, COURT//WIRE automatically initializes a persistent SQLite database (`./data/courtwire.db`) compatible with the PostgreSQL schema in `supabase/migrations/0001_initial_schema.sql`, starts the `AdaptiveScheduler`, and streams live updates via Server-Sent Events (`/api/stream/live`).

## Autonomous Cloudflare Workers Runtime (Zero External Dependencies)

COURT//WIRE runs **100% independently and automatically on Cloudflare Workers** using `@opennextjs/cloudflare`, **Cloudflare D1** (`DB`), **Cloudflare KV** (`CACHE`), and **Cloudflare Cron Triggers** (`cloudflare/worker.ts`):

- **Database (`D1Repository` in `src/lib/db/d1-repo.ts`)**: Full SQLite-compatible D1 adapter with automatic 30-team seeding and batched upserts. Schema in `cloudflare/migrations/0001_initial_schema.sql`.
- **Edge State (`src/lib/cloudflare/state.ts`)**: Persists `AdaptiveScheduler` state, Watchdog reports, and Play-by-Play cache across Worker isolates via Cloudflare KV (`CACHE`) with D1 `scheduler_state` fallback.
- **Autonomous Cron Triggers (`cloudflare/worker.ts`)**:
  - `* * * * *`: Runs `AdaptiveScheduler` (`LIVE_WINDOW` runs 3 sub-ticks at 15-second intervals within the minute window).
  - `*/10 * * * *`: Runs the Self-Healing Watchdog audit and restores healthy `PRIMARY` endpoints.
  - `0 5 * * *`: Daily forced full sync + Fantasy season stats refresh.
- **Cloudflare-Native SSE (`/api/stream/live`)**: Streams heartbeats and D1 change updates (`game_update`, `wire_item`) with automatic `retry: 3000` client reconnects under Worker execution limits.

### Local Cloudflare `workerd` Testing

```bash
npm run test:cf
```

This applies local D1 migrations, builds the OpenNext Cloudflare Worker, validates packaging via `wrangler deploy --dry-run`, starts `wrangler dev --local --test-scheduled`, verifies `/api/health` (`dbAdapter: "d1"`, `runtime: "cloudflare-workers"`), executes Cron Triggers, and validates all SSR routes, API routes, and SSE streaming.

### 1-Command Production Provisioning & Deployment

1. Authenticate Wrangler once (`npx wrangler login` or set `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).
2. Provision D1 + KV, apply remote migrations, build, and deploy:
   ```bash
   node scripts/cf-provision.mjs
   ```
3. (Optional) Add runtime secrets:
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put CRON_SECRET
   ```
4. Automated CI/CD is configured in `.github/workflows/deploy-cloudflare.yml` (runs gates, builds OpenNext Worker, applies D1 remote migrations, and deploys on push to `main`).

## Automated Verification Suite

Run all mandatory local quality gates sequentially:

```bash
npm run verify:all
```

Individual gate commands:

- `npm run test:ingest` — Gate 1: Verifies live ingestion from NBA Live CDN / ESPN API, Official NBA Injury Report PDF (`unpdf`), NBA Player Movement & Bluesky feeds, `TS%` / `is_clutch` math, DNP guards, and UPSERT idempotency.
- `npm run test:dedup` — Gate 2: Verifies `AdaptiveScheduler` state transitions (`IDLE_WINDOW`, `PREGAME_WARMUP`, `LIVE_WINDOW` 15s, `COOLDOWN_FINAL`) and semantic SHA-256 deduplication across corroborating sources.
- `npm run test:fantasy` — Verifies Fantasy Weekly Round & Season stats ingestion and Yahoo/ESPN/Sleeper/9-Cat math.
- `npm run lint:antislop` — Gate 3: Scans `src/` for forbidden Unicode emojis and disallowed gradient/pill classes.
- `npm run lint && npm run build` — Gate 3: Strict TypeScript, ESLint, and Next.js production build.
- `npm run test:cf` — Verifies full Cloudflare Workers runtime (`workerd` + D1 + KV + Cron Triggers + SSR + APIs + SSE).
- `npm run test:e2e` — Gate 4 & 5: Launches production server and verifies Desktop (`1440x900`) and Mobile (`390x844`) views in headless Chromium/Chrome/Edge.

## Architecture & Resilience

- **Dual-Source Circuit Breaker (`src/lib/ingest/circuit-breaker.ts`)**: Retries `PRIMARY` twice (`1s -> 3s` backoff) on HTTP `403`/`429`/`5xx`, `6000ms` timeout, or schema mismatch before tripping to `FALLBACK` for 15 minutes and recording state in `pipeline_health`.
- **Self-Healing Watchdog (`/api/cron/watchdog`)**: Audits `pipeline_health`, probes expired fallback windows to restore `PRIMARY` when healthy, recovers stale workers, and prunes overgrown caches.
- **Health Telemetry (`/api/health`)**: Returns subsystem status, runtime (`cloudflare-workers` | `nodejs`), adapter mode (`d1` | `sqlite` | `supabase`), latency metrics, table counts, and scheduler window.
- **Clutch Replay Stress Test (`/api/replay/start`, `/api/replay/step`, `/api/replay/stop`)**: Replays high-frequency Q4 clutch scoring and play-by-play diffs over SSE during NBA off-hours.
