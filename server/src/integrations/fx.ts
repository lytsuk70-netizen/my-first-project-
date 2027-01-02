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

/**
 * 02.01.2027 Юрій: reports convert currencies at the AVERAGE rate of the operation's year —
 * first his own exchanges in the app that year ($/€ ↔ ₴, weighted by amount), otherwise the NBU
 * yearly average. NBU averages are kept in fx_year: a past year is fetched once, the current year once a day.
 */
export type YearRate = { rate: number; source: 'app' | 'nbu' };
export type YearRates = Record<string, Record<string, YearRate>>; // year → cc → rate

export function averageOf(json: unknown): { rate: number; days: number } | null {
  if (!Array.isArray(json)) return null;
  const v = (json as any[]).map((r) => Number(r?.rate_per_unit ?? (Number(r?.rate) / (Number(r?.units) || 1)))).filter((x) => Number.isFinite(x) && x > 0);
  return v.length ? { rate: v.reduce((s, x) => s + x, 0) / v.length, days: v.length } : null;
}

let nbuFetch: (cc: string, year: number) => Promise<{ rate: number; days: number } | null> = async (cc, year) => {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 10000);
    const url = `https://bank.gov.ua/NBU_Exchange/exchange_site?start=${year}0101&end=${year}1231&valcode=${cc.toLowerCase()}&sort=exchangedate&order=asc&json`;
    const res = await fetch(url, { signal: ctl.signal }); clearTimeout(t);
    return res.ok ? averageOf(await res.json()) : null;
  } catch { return null; }
};
export function _setNbuFetch(f: typeof nbuFetch) { nbuFetch = f; }

async function nbuYear(cc: string, year: number): Promise<number | null> {
  const nowY = new Date().getUTCFullYear();
  const c = (await pool.query('SELECT rate::float8 AS rate, updated_at FROM fx_year WHERE cc = $1 AND year = $2', [cc, year])).rows[0];
  const fresh = c && (year < nowY ? true : Date.now() - new Date(c.updated_at).getTime() < 24 * 3600 * 1000);
  if (c && fresh) return Number(c.rate);
  if (year > nowY) return c ? Number(c.rate) : null;
  const got = await nbuFetch(cc, year);
  if (!got) return c ? Number(c.rate) : null;
  // a past year is final only when the whole year is in (the current year keeps updating)
  await pool.query(`INSERT INTO fx_year (cc, year, rate, days, updated_at) VALUES ($1,$2,$3,$4,now())
    ON CONFLICT (cc, year) DO UPDATE SET rate = EXCLUDED.rate, days = EXCLUDED.days, updated_at = now()`, [cc, year, got.rate, got.days]);
  return got.rate;
}

export async function yearRates(userId: string, fromYear: number, toYear: number, extra: string[] = []): Promise<YearRates> {
  const ccs = new Set<string>(extra.filter((c) => c !== 'UAH'));
  for (const r of (await pool.query(`SELECT DISTINCT currency FROM own_tx WHERE user_id = $1 AND currency <> 'UAH' AND deleted_at IS NULL
      AND op_date BETWEEN make_date($2, 1, 1) AND make_date($3, 12, 31)`, [userId, fromYear, toYear])).rows) ccs.add(r.currency);
  // his own exchanges: UAH side / currency side, both directions, only sensible pairs
  const app = (await pool.query(`SELECT extract(year FROM t.op_date)::int AS y, CASE WHEN fa.currency = 'UAH' THEN ta.currency ELSE fa.currency END AS cc,
      sum(CASE WHEN fa.currency = 'UAH' THEN t.amount ELSE t.amount_to END)::float8 AS uah,
      sum(CASE WHEN fa.currency = 'UAH' THEN t.amount_to ELSE t.amount END)::float8 AS fx
    FROM own_transfers t
    JOIN own_accounts fa ON fa.user_id = t.user_id AND fa.id = t.from_account_id
    JOIN own_accounts ta ON ta.user_id = t.user_id AND ta.id = t.to_account_id
    WHERE t.user_id = $1 AND t.deleted_at IS NULL AND t.amount > 0 AND t.amount_to > 0
      AND ((fa.currency = 'UAH') <> (ta.currency = 'UAH'))
      AND t.op_date BETWEEN make_date($2, 1, 1) AND make_date($3, 12, 31)
      AND (CASE WHEN fa.currency = 'UAH' THEN t.amount / t.amount_to ELSE t.amount_to / t.amount END) BETWEEN 3 AND 500
    GROUP BY 1, 2`, [userId, fromYear, toYear])).rows;
  const out: YearRates = {};
  for (let y = fromYear; y <= toYear; y++) {
    out[y] = {};
    for (const cc of ccs) {
      const a = app.find((r: any) => r.y === y && r.cc === cc);
      if (a && a.fx > 0) { out[y][cc] = { rate: a.uah / a.fx, source: 'app' }; continue; }
      const n = await nbuYear(cc, y);
      if (n) out[y][cc] = { rate: n, source: 'nbu' };
    }
  }
  return out;
}
