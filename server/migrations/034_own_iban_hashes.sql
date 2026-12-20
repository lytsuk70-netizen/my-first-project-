-- 20.12 (Юрій's receipts): his Кредо and Приват IBANs. Only sha256 hashes are kept — the IBANs are not in the code.
-- own_ibans.iban now holds sha256(IBAN) everywhere.
DELETE FROM own_ibans;
INSERT INTO own_ibans (user_id, iban, account_id)
SELECT a.user_id, v.h, a.id FROM (VALUES
  ('9a844a7184fd69d534148c6ccb99fc1a0dc26e389fae7f5e205ed708e8673593', 'кредо'),
  ('094099d2637b1400e2ac1b3c34e4c31d271930f8a7a13a5ad299f12b75a1dad8', 'приват')) v(h, n)
JOIN own_accounts a ON lower(btrim(a.name)) = v.n AND a.currency = 'UAH'
WHERE a.user_id IN (SELECT user_id FROM mono_hooks)
ON CONFLICT (user_id, iban) DO UPDATE SET account_id = EXCLUDED.account_id;
