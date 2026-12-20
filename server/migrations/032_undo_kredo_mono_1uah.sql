-- 20.12: Юрій wants to see the bot pair the 1 ₴ Кредо → Моно by itself — undo 031 (transfer removed, Mono side waits again)
UPDATE own_transfers SET deleted_at = now() WHERE id = 'tr_kredo_mono_20122016' AND deleted_at IS NULL;
UPDATE bank_inbox SET status = 'ignored'
WHERE chat_id = 'mono' AND type = 'income' AND amount::numeric = 1 AND status = 'transfer'
  AND occurred_at::date BETWEEN '2026-12-20' AND '2026-12-21';
