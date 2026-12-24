-- 24.12 Юрій: categories and accounts no longer used go to an archive — hidden when entering, still shown in the history and reports of their years
ALTER TABLE own_categories ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false;
-- the same for accounts (own_accounts.hidden is another thing: it takes the account's operations out of sight as well)
ALTER TABLE own_accounts ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false;
