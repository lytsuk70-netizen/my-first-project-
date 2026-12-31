/**
 * 27.12 Юрій «бот ще звіряв залишки по банку, якщо щось не збігається — обов'язково повідомляв»:
 * the balance a bank shows (Приват notice «Бал. 12 981.90₴», Кредобанк SMS «Zalyshok», monobank card balance) is
 * compared with the balance of the app account those payments go to. A difference of 1 ₴ or more is told in the bot
 * once (again when it changes), and «зійшлося» when it is gone. Nothing is ever changed to make the numbers agree.
 * An account with a payment still waiting for an answer is not compared (that payment isn't in the app yet).
 */
import { pool } from '../db.js';
import * as OWN from './own.js';
import { notifyOwners } from './bankTelegram.js';

/** monobank card balances from the last client-info (kept in memory, the API gives them every 2 hours). */
const monoBal = new Map<string, Map<string, { bal: number; at: number; label: string }>>(); // userId → accountId → card
export function noteMono(userId: string, accountId: string, card: string, label: string, bal: number, at: number) {
  const m = monoBal.get(userId) ?? new Map(); monoBal.set(userId, m);
  const k = accountId + '|' + card; const was = m.get(k);
  if (!was || at >= was.at) m.set(k, { bal, at, label });
}
/** after a payment is recorded: compare a few minutes later (once, however many payments come meanwhile) */
const timers = new Map<string, NodeJS.Timeout>();
export function scheduleCheck(userId: string) {
  if (timers.has(userId)) return;
  timers.set(userId, setTimeout(() => { timers.delete(userId); checkBalances(userId, true).catch((e) => console.error('[balance]', e?.message ?? e)); }, 4 * 60_000).unref());
}

const num = (s: string) => Number(String(s).replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'));
const fmt = (n: number) => n.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₴';

/** The bank balance found in a notice text, with the card it is for. */
export function balanceIn(raw: string): { bal: number; card: string } | null {
  const p = raw.match(/(\d\*\d{2})[\s\S]*?Бал\.\s*(-?[\d\s\u00a0\u202f]+(?:[.,]\d{1,2})?)\s*₴/);
  if (p) return { card: 'картка ' + p[1], bal: num(p[2]) };
  const k = raw.match(/^Кредобанк[\s\S]*?залишок\s*(-?[\d.]+)/i);
  if (k) return { card: 'SMS', bal: num(k[1]) };
  return null;
}

const last = new Map<string, number>();
export async function checkBalances(userId: string, force = false) {
  if (!force && Date.now() - (last.get(userId) ?? 0) < 5 * 60_000) return [];
  last.set(userId, Date.now());
  const { rows } = await pool.query(`SELECT DISTINCT ON (account_id, card) account_id, card, raw, occurred_at FROM (
      SELECT account_id, raw, occurred_at, coalesce(substring(raw from '\\d\\*\\d{2}'), 'SMS') AS card FROM bank_inbox
      WHERE user_id = $1 AND account_id IS NOT NULL AND NOT side AND NOT (gap AND status = 'ignored') AND occurred_at > now() - interval '30 days' AND (raw ~ 'Бал\\.' OR raw ~* '^Кредобанк.*залишок')) q
    ORDER BY account_id, card, occurred_at DESC`, [userId]);
  const cands = new Map<string, Array<{ card: string; bal: number; at: number }>>();
  for (const r of rows) {
    const b = balanceIn(String(r.raw)); if (!b) continue;
    const at = new Date(r.occurred_at).getTime();
    if (Date.now() - at < 3 * 60_000) { scheduleCheck(userId); return []; } // a notice just came: its payment may still be on the way into the app
    (cands.get(r.account_id) ?? cands.set(r.account_id, []).get(r.account_id)!).push({ card: b.card, bal: b.bal, at });
  }
  for (const [k, v] of monoBal.get(userId) ?? []) {
    const acc = k.split('|')[0];
    (cands.get(acc) ?? cands.set(acc, []).get(acc)!).push({ card: v.label, bal: v.bal, at: v.at });
  }
  if (!cands.size) return [];
  const { rows: waiting } = await pool.query(`SELECT DISTINCT account_id FROM bank_inbox WHERE user_id = $1 AND status IN ('pending','wait')
    AND created_at > now() - interval '3 days' AND account_id IS NOT NULL`, [userId]);
  const busy = new Set(waiting.map((r: any) => String(r.account_id)));
  const { accounts } = await OWN.accounts(userId) as any;
  const { rows: prev } = await pool.query('SELECT account_id, diff::float8 AS diff FROM balance_checks WHERE user_id = $1', [userId]);
  const before = new Map(prev.map((r: any) => [String(r.account_id), Number(r.diff)]));
  const { rows: offs } = await pool.query('SELECT account_id, amount::float8 AS amount, label FROM balance_offsets WHERE user_id = $1', [userId]).catch(() => ({ rows: [] as any[] }));
  const side = new Map(offs.map((r: any) => [String(r.account_id), r]));
  const out: string[] = [];
  for (const [accId, raw] of cands) {
    // 30.12 Юрій: Кредобанк «Кишеня» stays part of «Кредо» in the app, so its money is added to the card balance
    const o = side.get(accId);
    const list = o ? raw.map((c) => ({ ...c, bal: Math.round((c.bal + Number(o.amount)) * 100) / 100, card: `${c.card} + ${o.label} ${fmt(Number(o.amount))}` })) : raw;
    const a = accounts.find((x: any) => String(x.id) === accId); if (!a || a.currency !== 'UAH' || busy.has(accId)) continue;
    const app = num(a.balance);
    // the card whose balance this account follows (Приват: the main card; other cards' money may sit elsewhere)
    const best = list.map((c) => ({ ...c, diff: Math.round((c.bal - app) * 100) / 100 })).sort((x, y) => Math.abs(x.diff) - Math.abs(y.diff))[0];
    const was = before.get(accId);
    // 27.12 Юрій: kopecks are rounded the usual way (under 50 down, from 50 up) before comparing, so kopecks alone never
    // raise a warning; only whole hryvnias that differ after rounding both sides do.
    const uah = (v: number) => Math.sign(v) * Math.round(Math.abs(v));
    const off = uah(best.bal) !== uah(app);
    if (off && (was === undefined || Math.abs(best.diff - was) >= 1)) {
      out.push(`⚠️ Залишок не збігається — ${a.name} (${best.card}): у банку ${fmt(best.bal)}, у застосунку ${fmt(app)}, різниця ${fmt(Math.abs(best.diff))} (${best.diff > 0 ? 'у банку більше' : 'у застосунку більше'}). Можливо, якийсь платіж не записаний або записаний двічі.`);
    } else if (!off && was !== undefined && Math.abs(was) >= 1) {
      out.push(`✅ ${a.name}: залишок знову збігається з банком (${fmt(best.bal)}).`);
    }
    if (was === undefined || Math.abs(best.diff - was) >= 0.01) await pool.query(`INSERT INTO balance_checks (user_id, account_id, diff, bank, card, at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (user_id, account_id) DO UPDATE SET diff = $3, bank = $4, card = $5, at = now()`, [userId, accId, best.diff, best.bal, best.card]);
  }
  if (out.length) await notifyOwners(out.join('\n'));
  return out;
}
