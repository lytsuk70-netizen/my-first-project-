-- 20.12: the other side's IBAN of a bank operation (monobank gives counterIban); IBANs of Юрій's own accounts are learnt
-- from paired transfers (never written in code). Also: 20.12 20:51 Моно −1 ₴ «Мій Кредо IBAN» was in fact Моно → Приват
-- (receipt: to his PrivatBank IBAN), so the wrong «Моно → Кредо» transfer is removed and the Mono side waits for Приват's.
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS counter_iban TEXT;
CREATE TABLE IF NOT EXISTS own_ibans (
  user_id UUID NOT NULL, iban TEXT NOT NULL, account_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, iban)
);
UPDATE own_transfers t SET deleted_at = now()
WHERE t.deleted_at IS NULL AND t.op_date = '2026-12-20' AND t.amount = 1 AND t.id <> 'tr_kredo_mono_20122016'
  AND t.from_account_id IN (SELECT account_id FROM bank_inbox WHERE chat_id = 'mono' AND type = 'expense' AND amount::numeric = 1 AND occurred_at::date = '2026-12-20')
  AND t.to_account_id IN (SELECT id FROM own_accounts WHERE lower(btrim(name)) = 'кредо');
UPDATE bank_inbox SET status = 'pending'
WHERE chat_id = 'mono' AND type = 'expense' AND amount::numeric = 1 AND status = 'transfer' AND occurred_at::date = '2026-12-20';
