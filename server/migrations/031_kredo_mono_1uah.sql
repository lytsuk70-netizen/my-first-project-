-- 20.12 20:16 Kyiv: Юрій moved 1 ₴ Кредо → Моно (test). The Mono side came by webhook, the Кредо SMS did not pair,
-- so the transfer is written here once: «Переказ» Кредо → Моно 1 ₴ on 20.12, and the inbox row(s) are no longer waiting.
WITH m AS (
  SELECT user_id, account_id FROM bank_inbox
  WHERE chat_id = 'mono' AND type = 'income' AND amount::numeric = 1 AND occurred_at::date BETWEEN '2026-12-20' AND '2026-12-21'
    AND merchant ILIKE '%луцюк%' ORDER BY id DESC LIMIT 1
), k AS (
  SELECT a.user_id, a.id FROM own_accounts a JOIN m ON a.user_id = m.user_id
  WHERE a.currency = 'UAH' AND lower(btrim(a.name)) = 'кредо' LIMIT 1
)
INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, description, op_date)
SELECT m.user_id, 'tr_kredo_mono_20122016', k.id, m.account_id, 1, '', '2026-12-20'
FROM m JOIN k ON k.user_id = m.user_id
WHERE NOT EXISTS (SELECT 1 FROM own_transfers t WHERE t.user_id = m.user_id AND t.deleted_at IS NULL AND t.from_account_id = k.id
  AND t.to_account_id = m.account_id AND t.amount = 1 AND t.op_date = '2026-12-20')
ON CONFLICT DO NOTHING;

UPDATE bank_inbox SET status = 'transfer'
WHERE amount::numeric = 1 AND status IN ('pending','ignored') AND occurred_at::date BETWEEN '2026-12-20' AND '2026-12-21'
  AND chat_id IN ('mono','kredo');
