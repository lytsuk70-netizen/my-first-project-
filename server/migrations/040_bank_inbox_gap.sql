-- 30.12: a Кредобанк payment written from the balance gap between two SMS (its own SMS never reached the server)
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS gap BOOLEAN NOT NULL DEFAULT false;
