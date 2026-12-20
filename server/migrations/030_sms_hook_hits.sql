-- 20.12: every call of the SMS address is noted (what came, never the text) to see whether the iPhone automation works
ALTER TABLE sms_hooks ADD COLUMN IF NOT EXISTS last_hit TIMESTAMPTZ;
ALTER TABLE sms_hooks ADD COLUMN IF NOT EXISTS last_hit_kind TEXT;
ALTER TABLE sms_hooks ADD COLUMN IF NOT EXISTS hits INT NOT NULL DEFAULT 0;
