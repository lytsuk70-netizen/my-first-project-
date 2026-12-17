-- What voice input learned from the owner's corrections (phone keeps a copy; this one survives a reinstall and goes into backups).
CREATE TABLE IF NOT EXISTS voice_learn (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data    JSONB NOT NULL DEFAULT '{}',
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
