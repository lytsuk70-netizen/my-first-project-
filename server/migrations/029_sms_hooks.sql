-- 20.12: Кредобанк SMS forwarded by an iPhone «Команди» automation
CREATE TABLE IF NOT EXISTS sms_hooks (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  hook_key   TEXT NOT NULL UNIQUE,
  last_event TIMESTAMPTZ,
  last_text  TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
