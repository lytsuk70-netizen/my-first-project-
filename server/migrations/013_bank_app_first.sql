-- 10.12 Юрій: entries go into the app first, TALKO is only the archive.
-- A bank payment the bot records is in the app at once (status 'saved', talko_id NULL until archived);
-- the comment added before archiving waits here.
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS archive_error TEXT;
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS archive_dirty BOOLEAN NOT NULL DEFAULT false; -- a change made in the app (comment, category) that the archive still has to get
