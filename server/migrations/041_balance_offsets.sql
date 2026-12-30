-- 30.12 Юрій: money the bank keeps in a side account that the app counts inside the main one (Кредобанк «Кишеня»,
-- a savings account kept as part of «Кредо»). The balance check adds it to the card balance before comparing.
CREATE TABLE IF NOT EXISTS balance_offsets (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  amount     NUMERIC NOT NULL,
  label      TEXT NOT NULL,
  PRIMARY KEY (user_id, account_id)
);
INSERT INTO balance_offsets (user_id, account_id, amount, label)
  SELECT user_id, id, 360, 'Кишеня' FROM own_accounts WHERE id = 'finance_1794218887886_D4MNE5AmthPv44b4HaGP'
  ON CONFLICT DO NOTHING;
