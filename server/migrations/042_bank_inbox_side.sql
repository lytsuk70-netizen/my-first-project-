-- 30.12: a Кредобанк SMS about the savings «Кишеня» side of a move card ↔ Кишеня (its balance is the Кишеня's, not the card's)
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS side BOOLEAN NOT NULL DEFAULT false;
