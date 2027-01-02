-- 02.01.2027 Юрій: yearly average NBU rate (UAH per 1 unit) fetched once and kept, so past years are never looked up again.
CREATE TABLE IF NOT EXISTS fx_year (
  cc TEXT NOT NULL,
  year INT NOT NULL,
  rate NUMERIC(20,8) NOT NULL,
  days INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cc, year)
);
