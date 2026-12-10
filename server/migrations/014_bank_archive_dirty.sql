-- a change made in the app (comment, category) that the TALKO archive still has to get
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS archive_dirty BOOLEAN NOT NULL DEFAULT false;
