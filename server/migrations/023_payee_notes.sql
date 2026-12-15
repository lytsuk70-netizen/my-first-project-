-- Юрій 15.12: a comment he sets on a bank payment stays (the bank's text no longer shows over it),
-- and «запам'ятай» makes it the comment for every payment of that payee
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS fixed_note TEXT;
CREATE TABLE IF NOT EXISTS payee_notes (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  note       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
