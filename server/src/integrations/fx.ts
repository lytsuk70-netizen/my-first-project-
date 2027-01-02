/**
 * 02.01.2027 Юрій: reports must count currency operations like «Деньги ОК» — every $ / € operation
 * converted into hryvnias at today's rate. Official NBU rate, refreshed at most every 6 hours;
 * the last good rates are kept in fx_cache so a failed fetch never drops operations from reports.
 */
import { pool } from '../db.js';

export type Rates = { rates: Record<string, number>; date: string | null };
let mem: { at: number; v: Rates } | null = null;
const TTL = 6 * 3600 * 1000;

export function parseNbu(json: unknown): Rates {
  const rates: Record<string, number> = {};
  let date: string | null = null;
  if (Array.isArray(json)) for (const r of json as any[]) {
    const cc = String(r?.cc ?? '').toUpperCase(); const rate = Number(r?.rate);
    if (/^[A-Z]{3}$/.test(cc) && Number.isFinite(rate) && rate > 0) { rates[cc] = rate; date = date ?? (r?.exchangedate ? String(r.exchangedate) : null); }
  }
  return { rates, date };
}

async function fromDb(): Promise<Rates> {
  const r = await pool.query('SELECT cc, rate::float8 AS rate, rate_date FROM fx_cache');
  const rates: Record<string, number> = {};
  for (const x of r.rows) rates[x.cc] = Number(x.rate);
  return { rates, date: r.rows[0]?.rate_date ?? null };
}

export async function saveRates(v: Rates) {
  for (const [cc, rate] of Object.entries(v.rates)) {
    await pool.query(`INSERT INTO fx_cache (cc, rate, rate_date, updated_at) VALUES ($1, $2, $3, now())
      ON CONFLICT (cc) DO UPDATE SET rate = EXCLUDED.rate, rate_date = EXCLUDED.rate_date, updated_at = now()`, [cc, rate, v.date]);
  }
  mem = { at: Date.now(), v };
}

export async function currentRates(): Promise<Rates> {
  if (mem && Date.now() - mem.at < TTL && Object.keys(mem.v.rates).length) return mem.v;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json', { signal: ctl.signal });
    clearTimeout(t);
    if (res.ok) { const v = parseNbu(await res.json()); if (v.rates.USD) { await saveRates(v); return v; } }
  } catch { /* offline: fall back to the last saved rates */ }
  const v = await fromDb();
  mem = { at: Date.now() - TTL + 10 * 60 * 1000, v }; // retry the fetch in 10 min
  return v;
}

/** tests only */
export function _setRates(v: Rates | null) { mem = v ? { at: Date.now(), v } : null; }
