-- 20.12: an estimate of how long the free Neon database was awake this month (Neon counts compute hours)
CREATE TABLE IF NOT EXISTS db_usage (
  month TEXT PRIMARY KEY,
  awake_ms BIGINT NOT NULL DEFAULT 0,
  alerted INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
