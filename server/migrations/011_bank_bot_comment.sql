-- «✍️ Додати коментар» in the bank bot: which inbox item waits for Юрій's comment
ALTER TABLE bank_bots ADD COLUMN IF NOT EXISTS await_comment BIGINT;
