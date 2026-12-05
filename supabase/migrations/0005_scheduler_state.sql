-- Persistent sync/scheduler state key-value store (mirrors Cloudflare D1 scheduler_state)

CREATE TABLE IF NOT EXISTS scheduler_state (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
