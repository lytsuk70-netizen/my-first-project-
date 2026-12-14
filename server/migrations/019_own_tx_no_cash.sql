-- operations imported from old books (BAS history) that moved no money: kept in the history, not in balances (14.12)
ALTER TABLE own_tx ADD COLUMN IF NOT EXISTS no_cash boolean NOT NULL DEFAULT false;
