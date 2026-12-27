-- 27.12 Юрій: the bot compares each bank's balance with the app and reports a difference once (and when it is gone)
CREATE TABLE IF NOT EXISTS balance_checks (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  diff numeric NOT NULL,
  bank numeric,
  card text,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, account_id)
);
