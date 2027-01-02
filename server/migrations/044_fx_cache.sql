-- 02.01.2027: last official NBU rates (UAH per 1 unit), used by reports for currency operations, like «Деньги ОК».
CREATE TABLE IF NOT EXISTS fx_cache (
  cc TEXT PRIMARY KEY,
  rate NUMERIC(20,8) NOT NULL,
  rate_date TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
