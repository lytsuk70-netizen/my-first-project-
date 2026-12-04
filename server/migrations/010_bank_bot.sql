-- PrivatBank notifications forwarded to the user's own bot (no sign-in to the Telegram account needed).
CREATE TABLE bank_bots (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_enc   TEXT NOT NULL,
  username    TEXT,
  chat_id     TEXT,
  link_code   TEXT NOT NULL,
  update_offset BIGINT NOT NULL DEFAULT 0,
  last_error  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
