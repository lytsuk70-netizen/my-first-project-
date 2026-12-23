-- 23.12: the bot's «на яку статтю?» message (with buttons) for each waiting payment; NULL = ask again with buttons
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS asked_msg BIGINT;
