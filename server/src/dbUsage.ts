/**
 * Neon's free plan gives 100 compute-hours a month; when they run out every query fails (20.12 outage).
 * The database wakes on a query and sleeps 5 minutes after the last one, so the awake time is estimated
 * here from the moments the pool hands out a connection. 0.25 CU is the smallest compute: that is what
 * an idle personal app runs on. The owner's bot is told at 60 % and 85 % of the month's limit.
 */
import { pool } from './db.js';

const SLEEP_AFTER = 5 * 60_000;
const CU = 0.25;
const LIMIT_CU_H = 100;
let lastUse = 0;
let awakeUntil = 0;
let month = '';
let awakeMs = 0;
let alerted = 0;
let loaded = false;
let savedAt = 0;
let saving = false;

const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);

/** True when the database was used in the last few minutes (it is awake, a round costs nothing extra). */
export function dbAwake(ms = 4 * 60_000) { return Date.now() - lastUse < ms; }

/**
 * Background rounds run when the database is awake anyway; otherwise at most once every `everyMs`.
 * Six hourly rounds at different minutes kept the database awake half of every hour.
 */
const forcedAt = new Map<string, number>();
export function roundAllowed(name: string, everyMs = 6 * 3600_000) {
  if (dbAwake()) return true;
  const t = forcedAt.get(name) ?? 0;
  if (Date.now() - t < everyMs) return false;
  forcedAt.set(name, Date.now());
  return true;
}

export function usage() {
  const cuH = (awakeMs / 3600_000) * CU;
  return { month, awakeHours: Math.round(awakeMs / 36_000) / 100, estCuHours: Math.round(cuH * 10) / 10, limitCuHours: LIMIT_CU_H, percent: Math.round((cuH / LIMIT_CU_H) * 100) };
}

function note() {
  const now = Date.now();
  lastUse = now;
  const m = monthKey(now);
  if (m !== month) { month = m; awakeMs = 0; alerted = 0; awakeUntil = 0; loaded = false; }
  const from = Math.max(now, awakeUntil);
  awakeMs += Math.max(0, now + SLEEP_AFTER - from);
  awakeUntil = now + SLEEP_AFTER;
  if (!saving && (!loaded || now - savedAt > 10 * 60_000)) { saving = true; setImmediate(() => { save().finally(() => { saving = false; }); }); }
}

async function save() {
  try {
    if (!loaded) {
      const { rows } = await pool.query('SELECT awake_ms, alerted FROM db_usage WHERE month = $1', [month]);
      if (rows[0]) { awakeMs += Number(rows[0].awake_ms); alerted = Math.max(alerted, Number(rows[0].alerted)); }
      loaded = true;
    }
    savedAt = Date.now();
    await pool.query(`INSERT INTO db_usage (month, awake_ms, alerted, updated_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (month) DO UPDATE SET awake_ms = $2, alerted = $3, updated_at = now()`, [month, Math.round(awakeMs), alerted]);
    const u = usage();
    const level = u.percent >= 85 ? 85 : u.percent >= 60 ? 60 : 0;
    if (level > alerted) {
      alerted = level;
      await pool.query('UPDATE db_usage SET alerted = $2 WHERE month = $1', [month, alerted]);
      const { notifyOwners } = await import('./integrations/bankTelegram.js');
      await notifyOwners(`⚠️ База «Гроші ОК» цього місяця вже використала приблизно ${u.percent}% безкоштовного ліміту Neon (${u.estCuHours} з ${LIMIT_CU_H} год). Якщо дійде до 100%, застосунок зупиниться до 1-го числа. Напишіть Claude.`);
    }
  } catch (e: any) { console.error('[db-usage]', e?.message ?? e); }
}

export function startDbUsage() { pool.on('acquire', note); }
