-- Backup copies of everything on Юрій's own Google Drive (10.12): for restoring if the app breaks.
CREATE TABLE IF NOT EXISTS drive_backup (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  url        TEXT,
  token      TEXT NOT NULL,
  dirty      BOOLEAN NOT NULL DEFAULT true,
  last_at    TIMESTAMPTZ,
  last_size  INT,
  last_error TEXT
);
-- What the phone holds and TALKO does not yet (the phone's queue), so a copy has it too.
CREATE TABLE IF NOT EXISTS phone_snapshot (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ops     JSONB NOT NULL DEFAULT '[]',
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
