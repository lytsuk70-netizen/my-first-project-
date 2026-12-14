-- «✍️ Додати коментар» waits only a short while (14.12: a comment typed the next day went to yesterday's payment)
ALTER TABLE bank_bots ADD COLUMN IF NOT EXISTS await_comment_at TIMESTAMPTZ;
UPDATE bank_bots SET await_comment = NULL;
-- 14.12 repair: «Аналіз» belongs to the 770 ₴ OXFMEDCLINIC payment, not to the 930 ₴ CAFE-B… one of 13.12
UPDATE bank_inbox SET note = NULL, archive_dirty = (talko_id IS NOT NULL)
 WHERE note = 'Аналіз' AND merchant ILIKE 'CAFE%' AND status = 'saved'
   AND floor(replace(replace(amount, ' ', ''), ',', '.')::numeric) = 930 AND occurred_at >= '2026-12-12' AND occurred_at < '2026-12-14';
UPDATE bank_inbox SET note = 'Аналіз', archive_dirty = (talko_id IS NOT NULL)
 WHERE merchant ILIKE 'OXFMED%' AND status = 'saved' AND note IS NULL
   AND floor(replace(replace(amount, ' ', ''), ',', '.')::numeric) = 770 AND occurred_at >= '2026-12-13T22:00:00Z' AND occurred_at < '2026-12-15';
