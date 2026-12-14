-- 14.12 Юрій: the app keeps its own books; TALKO gets separate accounts «Банк ФОП Луцюк Ю.П.», «Банк ПВ-3», «Банк ПВ-5», «Банк ПВ-6», «Банк ПВ», «Банк Баня»
-- fed from the app (operations of the matching categories, with the project, plus «Внесок власника» when paid from personal money).
CREATE TABLE IF NOT EXISTS talko_mirror_state (
  user_id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  plan jsonb,
  planned_at timestamptz,
  last_run timestamptz,
  last_error text,
  report jsonb
);
CREATE TABLE IF NOT EXISTS talko_mirror (
  user_id uuid NOT NULL,
  key text NOT NULL,            -- '<own id>:main' | '<own id>:contrib' | '<own transfer id>:tr'
  talko_id text NOT NULL,
  account_id text NOT NULL,
  fp text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
-- the new expense category exists in TALKO with this id; the app gets it too (only for users on their own books)
INSERT INTO own_categories (user_id, id, name, type, parent_id)
SELECT m.user_id, v.id, v.name, 'expense', NULL FROM own_mode m
CROSS JOIN (VALUES ('Pa04XqdTH1r0uzF206a6', 'Витрати ФОП Луцюк Ю.П.'), ('fbmtr6RLKLo82AupK6lW', 'Баня'), ('jUqerFOHwWood0AeAMah', 'ПВ-6')) AS v(id, name)
WHERE m.enabled AND NOT EXISTS (SELECT 1 FROM own_categories c WHERE c.user_id = m.user_id AND lower(c.name) = lower(v.name) AND NOT c.deleted)
ON CONFLICT DO NOTHING;
