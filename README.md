# COURT//WIRE

Real-time NBA Matchup Center, 12-Column Live Box Score Telemetry, Official NBA Injury PDF Parser, and Corroborated Insider Wire Terminal.

## 1-Command Local Startup

```bash
npm install && npm run dev
```

Open `http://localhost:3000`. Without external configuration, COURT//WIRE automatically initializes a persistent SQLite database (`./data/courtwire.db`) compatible with the PostgreSQL schema in `supabase/migrations/0001_initial_schema.sql`, starts the `AdaptiveScheduler`, and streams live updates via Server-Sent Events (`/api/stream/live`).

## Automated Verification Suite

Run all 5 mandatory quality gates sequentially:

```bash
npm run verify:all
```

Individual gate commands:

- `npm run test:ingest` — Gate 1: Verifies live ingestion from NBA Live CDN / ESPN API, Official NBA Injury Report PDF (`unpdf`), NBA Player Movement & Bluesky feeds, `TS%` / `is_clutch` math, DNP guards, and UPSERT idempotency.
- `npm run test:dedup` — Gate 2: Verifies `AdaptiveScheduler` state transitions (`IDLE_WINDOW`, `PREGAME_WARMUP`, `LIVE_WINDOW` 15s, `COOLDOWN_FINAL`) and semantic SHA-256 deduplication across corroborating sources.
- `npm run lint:antislop` — Gate 3: Scans `src/` for forbidden Unicode emojis and disallowed gradient/pill classes.
- `npm run lint && npm run build` — Gate 3: Strict TypeScript, ESLint, and Next.js production build.
- `npm run test:e2e` — Gate 4 & 5: Launches production server and verifies Desktop (`1440x900`) and Mobile (`390x844`) views in headless Chromium, SSE live DOM score updates with Box Score scroll preservation, Player Drawer (`Escape` & Close), `/standings`, `/injuries`, `/api/health`, and `/api/cron/watchdog`.

## Architecture & Resilience

- **Dual-Source Circuit Breaker (`src/lib/ingest/circuit-breaker.ts`)**: Retries `PRIMARY` twice (`1s -> 3s` backoff) on HTTP `403`/`429`/`5xx`, `6000ms` timeout, or schema mismatch before tripping to `FALLBACK` for 15 minutes and recording state in `pipeline_health`.
- **Self-Healing Watchdog (`/api/cron/watchdog`)**: Audits `pipeline_health`, probes expired fallback windows to restore `PRIMARY` when healthy, recovers stale workers, and prunes overgrown caches.
- **Health Telemetry (`/api/health`)**: Returns subsystem status, adapter mode (`sqlite` | `supabase`), latency metrics, table counts, and scheduler window.
- **Clutch Replay Stress Test (`/api/replay/start`, `/api/replay/step`, `/api/replay/stop`)**: Replays high-frequency Q4 clutch scoring and play-by-play diffs over SSE during NBA off-hours.

## Production Deployment

1. Copy `.env.example` to `.env.local` and configure `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, and `CRON_SECRET`.
2. Apply `supabase/migrations/0001_initial_schema.sql` to your Supabase PostgreSQL 16 database.
3. Deploy via Vercel (`vercel --prod`) or Cloudflare Pages (`@opennextjs/cloudflare`).
4. Schedule cron triggers against `/api/cron/tick` (every 1 minute) and `/api/cron/watchdog` (every 10 minutes) with `Authorization: Bearer <CRON_SECRET>`.
