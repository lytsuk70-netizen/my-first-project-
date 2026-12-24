-- 24.12: the bot asked «з якого / на який рахунок?» for this own-money notice
ALTER TABLE bank_inbox ADD COLUMN IF NOT EXISTS peer_asked BOOLEAN NOT NULL DEFAULT false;
