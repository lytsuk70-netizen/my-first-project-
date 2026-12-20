-- 20.12: monobank payments come in by webhook (personal API token entered by the user in the app)
CREATE TABLE IF NOT EXISTS mono_hooks (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_enc  TEXT NOT NULL,
  hook_key   TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  cards      JSONB NOT NULL DEFAULT '[]',
  last_event TIMESTAMPTZ,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
