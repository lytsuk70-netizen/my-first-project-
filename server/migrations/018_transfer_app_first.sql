-- A transfer is saved in the app at once (14.12, Юрій: «в мобільному додатку миттєво має зберігатися»);
-- the TALKO archive gets it afterwards in the background.
ALTER TABLE talko_transfer_log ADD COLUMN IF NOT EXISTS client_id TEXT;
ALTER TABLE talko_transfer_log ADD COLUMN IF NOT EXISTS pending_archive BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE talko_transfer_log ADD COLUMN IF NOT EXISTS archive_error TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS talko_transfer_log_client ON talko_transfer_log (user_id, client_id) WHERE client_id IS NOT NULL;
