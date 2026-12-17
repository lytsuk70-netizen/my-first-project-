-- 17.12: Юрій's answer to «✍️ Напишіть коментар до 1 420 ₴ — Думна Ангелина» landed on 57 ₴ Таврія В.
-- Move it to the 1 420 ₴ payment and take it off the 57 ₴ one; the archiver writes both into the app's books.
UPDATE bank_inbox SET note = '2 листа USB 8мм 25 анкерів 10*8', archive_dirty = (talko_id IS NOT NULL)
 WHERE status = 'saved' AND merchant ILIKE '%Думна%' AND floor(replace(replace(amount, ' ', ''), ',', '.')::numeric) = 1420
   AND created_at > '2026-12-16';
UPDATE bank_inbox SET note = NULL, archive_dirty = (talko_id IS NOT NULL)
 WHERE status = 'saved' AND note = '2 листа USB 8мм 25 анкерів 10*8' AND floor(replace(replace(amount, ' ', ''), ',', '.')::numeric) = 57
   AND created_at > '2026-12-16';
