-- The user's own Telegram account, signed in once, so the server can read the bank's notification chat (PrivatBank).
CREATE TABLE tg_user_sessions (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_id         INTEGER NOT NULL,
  api_hash_enc   TEXT NOT NULL,
  phone          TEXT NOT NULL,
  session_enc    TEXT,
  status         TEXT NOT NULL DEFAULT 'pending',
  bank_chat_id   TEXT,
  bank_chat_name TEXT,
  last_msg_id    BIGINT NOT NULL DEFAULT 0,
  last_error     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every bank notification: written to TALKO by itself when the payee is known, otherwise waits for the user's choice.
CREATE TABLE bank_inbox (
  id          SERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id     TEXT NOT NULL,
  msg_id      BIGINT NOT NULL,
  raw         TEXT NOT NULL,
  type        TEXT,
  amount      TEXT,
  currency    TEXT,
  merchant    TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  account_id  TEXT,
  category_id TEXT,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | saved | dup | ignored | error | skip
  talko_id    TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, chat_id, msg_id)
);
CREATE INDEX bank_inbox_pending ON bank_inbox (user_id, status);
-- Payee → category the user chose once; used for every later payment to the same payee.
CREATE TABLE payee_rules (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  type        TEXT NOT NULL,
  category_id TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key, type)
);
