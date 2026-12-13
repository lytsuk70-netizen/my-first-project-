-- The app's own books (Юрій, 13.12: TALKO off; the archive only on Google Drive and in the app).
-- Ids are text and keep the TALKO ids of imported rows, so everything that points to them (phone, bot, files, times) stays valid.
CREATE TABLE IF NOT EXISTS own_mode (
  user_id     uuid PRIMARY KEY,
  enabled     boolean NOT NULL DEFAULT false,
  imported_at timestamptz,
  report      jsonb
);
CREATE TABLE IF NOT EXISTS own_accounts (
  user_id uuid NOT NULL, id text NOT NULL, name text NOT NULL, type text NOT NULL DEFAULT 'other', currency text NOT NULL DEFAULT 'UAH',
  opening_balance numeric(20,8) NOT NULL DEFAULT 0, hidden boolean NOT NULL DEFAULT false, sort int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS own_categories (
  user_id uuid NOT NULL, id text NOT NULL, name text NOT NULL, type text NOT NULL, parent_id text, deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS own_projects (
  user_id uuid NOT NULL, id text NOT NULL, name text NOT NULL, PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS own_tx (
  user_id uuid NOT NULL, id text NOT NULL, type text NOT NULL, amount numeric(20,8) NOT NULL, currency text NOT NULL DEFAULT 'UAH',
  amount_base numeric(20,8), account_id text NOT NULL, category_id text, project_id text, description text NOT NULL DEFAULT '',
  counterparty text NOT NULL DEFAULT '', op_date date NOT NULL, source text NOT NULL DEFAULT 'app',
  created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS own_tx_date ON own_tx (user_id, op_date DESC);
CREATE TABLE IF NOT EXISTS own_transfers (
  user_id uuid NOT NULL, id text NOT NULL, from_account_id text NOT NULL, to_account_id text NOT NULL, amount numeric(20,8) NOT NULL,
  amount_to numeric(20,8), description text NOT NULL DEFAULT '', op_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, PRIMARY KEY (user_id, id)
);
CREATE TABLE IF NOT EXISTS own_files (
  id serial PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, content_type text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
