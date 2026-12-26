-- 26.12 Юрій: money on the Mono ФОП account goes to the app account «ФОП», not «Моно»
ALTER TABLE mono_hooks ADD COLUMN IF NOT EXISTS fop_cards jsonb NOT NULL DEFAULT '[]';
