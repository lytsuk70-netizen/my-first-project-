-- Юрій 15.12: no city in bank comments; fix the one payment he pointed at (65 ₴, 15.12, «REDWHITE, m. Khmelnytsk»)
UPDATE bank_inbox SET merchant = 'REDWHITE'
 WHERE merchant = 'REDWHITE, m. Khmelnytsk' AND (occurred_at AT TIME ZONE 'Europe/Kyiv')::date = DATE '2026-12-15';
UPDATE own_tx SET description = 'REDWHITE'
 WHERE description LIKE 'REDWHITE, m. Khmelnytsk%' AND op_date = DATE '2026-12-15' AND deleted_at IS NULL;
