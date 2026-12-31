/**
 * Кредобанк sends free transaction SMS («16.12.26 17:41 Spysannia 8932.00 UAH. Zalyshok: …»). An iPhone «Команди»
 * automation forwards every SMS from KREDOBANK to /api/hooks/sms/<key>; payments go the Приват way.
 * Codes and anything that is not a payment are dropped and never stored.
 */
import { randomBytes } from 'node:crypto';
import { pool } from '../db.js';
import * as OWN from './own.js';
import { handleReady, notifyOwners } from './bankTelegram.js';
let warnedEmpty = 0;

const CUR: Record<string, string> = { UAH: 'UAH', USD: 'USD', EUR: 'EUR', PLN: 'PLN' };

export function parseKredo(text: string) {
  const m = text.match(/(\d{2})\.(\d{2})\.(\d{2})\s+(\d{1,2}):(\d{2})\s+(Spysannia|Zarakhuvannia|Списання|Зарахування)\s+([\d\s]+[.,]\d{2})\s*([A-Z]{3})/i);
  if (!m) return null;
  const [, d, mo, y, hh, mm, kind, amt, cur] = m;
  // the SMS time is Kyiv time; Kyiv is UTC+2 in winter, UTC+3 in summer
  const guess = new Date(Date.UTC(2000 + Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm)));
  const kyiv = new Date(guess.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' }));
  const utc = new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }));
  const at = new Date(guess.getTime() - (kyiv.getTime() - utc.getTime()));
  const bal = text.match(/Zalyshok:\s*([\d\s]+[.,]\d{2})/i)?.[1]?.replace(/\s/g, '').replace(',', '.') ?? null;
  return {
    at, type: /spys|спис/i.test(kind) ? 'expense' as const : 'income' as const,
    amount: Number(amt.replace(/\s/g, '').replace(',', '.')).toFixed(2), currency: CUR[cur.toUpperCase()] ?? cur.toUpperCase(), balance: bal,
  };
}

export async function hookKey(userId: string) {
  const r = (await pool.query('SELECT hook_key, last_event, last_hit, last_hit_kind, hits FROM sms_hooks WHERE user_id = $1', [userId])).rows[0];
  if (r) return { key: r.hook_key as string, lastEvent: r.last_event, lastHit: r.last_hit, lastHitKind: r.last_hit_kind, hits: r.hits };
  const key = randomBytes(18).toString('base64url');
  await pool.query('INSERT INTO sms_hooks (user_id, hook_key) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING', [userId, key]);
  return { key: (await pool.query('SELECT hook_key FROM sms_hooks WHERE user_id = $1', [userId])).rows[0].hook_key as string, lastEvent: null };
}

async function kredoAccount(userId: string, currency: string) {
  const { accounts } = await OWN.accounts(userId) as any;
  return accounts.find((a: any) => a.currency === currency && /^кредо$/i.test(String(a.name).trim()))
    ?? accounts.find((a: any) => a.currency === currency && /кредо/i.test(String(a.name)));
}

/** What reached the address (method, size, whether it was a payment) — never the text itself. */
export async function noteHit(key: string, kind: string) {
  await pool.query('UPDATE sms_hooks SET last_hit = now(), last_hit_kind = $2, hits = hits + 1 WHERE hook_key = $1', [key, kind.slice(0, 120)]);
}

export async function onSms(key: string, text: string, how = 'POST') {
  const h = (await pool.query('SELECT user_id FROM sms_hooks WHERE hook_key = $1', [key])).rows[0];
  if (!h) return false;
  const n = text ? await kredoFromText(h.user_id, text) : 0;
  await noteHit(key, !text ? `${how}: порожньо` : n ? `${how}: платежів ${n}` : `${how}: текст ${text.length} симв., не платіж`);
  if (!text && Date.now() - warnedEmpty > 120_000) {
    // the automation ran but sent nothing: the action misses «Метод: POST» / «Тіло запиту: Файл» (20.12)
    warnedEmpty = Date.now();
    await notifyOwners(`⚠️ SMS Кредобанку дійшло до сервера порожнім (${how}). У «Командах» → автоматизація Zalyshok → дія «Отримати вміст URL» → «›»: Метод — POST, Тіло запиту — Файл → «Вхідні дані команди». Поки що можна просто переслати SMS Кредобанку цьому боту.`).catch(() => {});
  }
  return true;
}

/**
 * Кредобанк SMS text — from the iPhone automation, or forwarded / pasted into the bot chat (several at once too).
 * Each payment goes the Приват way; returns how many payments were found. Codes are ignored.
 */
export async function kredoFromText(userId: string, text: string) {
  const parts = text.split(/(?=\d{2}\.\d{2}\.\d{2}\s+\d{1,2}:\d{2}\s+(?:Spysannia|Zarakhuvannia|Списання|Зарахування))/i);
  let n = 0;
  for (const part of parts) {
    const p = parseKredo(part);
    if (!p) continue;
    const acc = await kredoAccount(userId, p.currency);
    if (!acc) continue;
    n++;
    await pool.query('UPDATE sms_hooks SET last_event = now() WHERE user_id = $1', [userId]).catch(() => {});
    const raw = `Кредобанк ${p.type === 'expense' ? '−' : '+'}${p.amount} ${p.currency}${p.balance ? ` · залишок ${p.balance}` : ''}`; // 27.12: the balance, for the balance check
    // one row per SMS: date+time+kind+amount+balance identify it (the same SMS forwarded twice is ignored)
    const k = `${p.at.toISOString()}|${p.type}|${p.amount}|${p.balance ?? ''}`;
    // 30.12: the SMS of a payment the bot already wrote from the balance gap (below) is that same payment — never twice
    if (p.balance) {
      const g = await pool.query(`SELECT 1 FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND raw = $2 AND gap
        AND abs(extract(epoch FROM occurred_at - $3::timestamptz)) < 3 * 86400`, [userId, raw, p.at.toISOString()]);
      if (g.rows.length) continue;
    }
    const fresh = await handleReady(userId, 'kredo', k, raw, p.at, { amount: p.amount, currency: p.currency, type: p.type, merchant: '', accountId: String(acc.id) });
    // 31.12: only a newly kept SMS can show a move or a gap (an SMS sent again found the gap check re-running on its own rows)
    if (fresh && p.balance) {
      await markMoves(userId, String(acc.id)).catch((e) => console.error('[sms] moves', e?.message ?? e));
      await findGaps(userId, String(acc.id), p.currency).catch((e) => console.error('[sms] gaps', e?.message ?? e));
    }
  }
  return n;
}

const balOf = (raw: string) => { const m = raw.match(/залишок\s+(-?[\d.]+)/); return m ? Number(m[1]) : null; };
const signed = (raw: string) => { const m = raw.match(/Кредобанк\s+([−+-])([\d.]+)/); return m ? (m[1] === '+' ? 1 : -1) * Number(m[2]) : null; };

/**
 * 30.12 Юрій «хай находить 2-й платіж»: two Кредобанк payments of 10 000 ₴ a minute apart, only the first SMS reached the
 * server (the iPhone automation can skip an SMS). Every SMS carries the balance after it, so between two SMS in time
 * order: balance before + this payment must equal the balance after. If not, the difference is a payment whose SMS never
 * came: it is written as a new bank payment (the bot asks the category, like any other) and the owner is told why.
 */
export async function findGaps(userId: string, accountId: string, currency: string) {
  const { rows } = await pool.query(`SELECT id, raw, occurred_at FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND account_id = $2
    AND raw LIKE '%залишок%' AND NOT side AND NOT (gap AND status = 'ignored') AND occurred_at > now() - interval '5 days' ORDER BY occurred_at, id`, [userId, accountId]);
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const ba = balOf(a.raw), bb = balOf(b.raw), sb = signed(b.raw);
    if (ba === null || bb === null || sb === null) continue;
    const miss = Math.round((bb - (ba + sb)) * 100) / 100;
    if (Math.abs(miss) < 0.01) continue;
    const after = (ba + miss).toFixed(2);
    const raw = `Кредобанк ${miss < 0 ? '−' : '+'}${Math.abs(miss).toFixed(2)} ${currency}${` · залишок ${after}`}`;
    const at = new Date(new Date(b.occurred_at).getTime() - 30_000);
    const key = `gap|${accountId}|${a.id}|${b.id}`;
    const made = await handleReady(userId, 'kredo', key, raw, at, { amount: Math.abs(miss).toFixed(2), currency, type: miss < 0 ? 'expense' : 'income', merchant: '', accountId });
    if (!made) continue;
    await pool.query("UPDATE bank_inbox SET gap = true WHERE user_id = $1 AND chat_id = 'kredo' AND raw = $2 AND occurred_at = $3", [userId, raw, at]);
    const t = (d: any) => new Date(d).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    await notifyOwners(`⚠️ Одна SMS Кредобанку не дійшла до мене. За залишками між SMS ${t(a.occurred_at)} і ${t(b.occurred_at)} бракує платежу ${miss < 0 ? '−' : '+'}${Math.abs(miss).toFixed(2)} ${currency}. Я записав його як новий платіж з Кредо — оберіть статтю (або «Переказ між моїми»).`).catch(() => {});
  }
}

/**
 * 31.12 Юрій «я ці гроші перевів на депозит Кредобанк»: money moved between the Кредо card and the savings «Кишеня»
 * comes as two SMS a moment apart (−X with the card balance, +X with the Кишеня balance, or the other way round). In the
 * app «Кишеня» is part of «Кредо», so this is nothing to record: both SMS are set aside, the Кишеня one is marked as the
 * other balance (it is not the card's, so no gap is seen from it) and its balance is what the check adds to the card.
 */
export async function markMoves(userId: string, accountId: string) {
  const { rows } = await pool.query(`SELECT id, raw, occurred_at, status, side, gap FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND account_id = $2
    AND raw LIKE '%залишок%' AND occurred_at > now() - interval '5 days' ORDER BY occurred_at, id`, [userId, accountId]);
  const real = rows.filter((r: any) => !r.gap);
  for (let i = 0; i < real.length; i++) for (let j = i + 1; j < real.length; j++) {
    const x = real[i], y = real[j];
    if (Math.abs(new Date(y.occurred_at).getTime() - new Date(x.occurred_at).getTime()) > 180_000) break;
    const sx = signed(x.raw), sy = signed(y.raw);
    if (sx === null || sy === null || sx + sy !== 0 || x.side || y.side) continue;
    const e = sx < 0 ? x : y, inc = sx < 0 ? y : x, amt = Math.abs(sx);
    const before = real.filter((r: any) => !r.side && r.id !== x.id && r.id !== y.id && new Date(r.occurred_at) <= new Date(x.occurred_at)).pop();
    const b0 = before ? balOf(before.raw) : null;
    if (b0 === null) continue;
    let pocket: any = null;
    if (Math.abs(b0 - amt - balOf(e.raw)!) < 0.01) pocket = inc;        // card → Кишеня
    else if (Math.abs(b0 + amt - balOf(inc.raw)!) < 0.01) pocket = e;   // Кишеня → card
    if (!pocket) continue;
    await pool.query("UPDATE bank_inbox SET side = (id = $3), status = CASE WHEN status IN ('pending','wait') THEN 'ignored' ELSE status END WHERE id IN ($1,$2)", [x.id, y.id, pocket.id]);
    // the card's gap rows the move made look like missing payments are set aside too
    await pool.query(`UPDATE bank_inbox SET status = 'ignored' WHERE user_id = $1 AND chat_id = 'kredo' AND account_id = $2 AND gap AND status IN ('pending','wait')
      AND occurred_at > $3::timestamptz AND occurred_at <= $4::timestamptz + interval '1 minute'`, [userId, accountId, before.occurred_at, y.occurred_at]);
    await pool.query(`INSERT INTO balance_offsets (user_id, account_id, amount, label) VALUES ($1,$2,$3,'Кишеня')
      ON CONFLICT (user_id, account_id) DO UPDATE SET amount = $3, label = 'Кишеня'`, [userId, accountId, balOf(pocket.raw)]);
  }
}

/** 31.12: the 30.12 18:26–18:27 move card → «Кишеня» was read as missing payments (−10 905, +10 544, +361) — set right once. */
export async function settleMove3012(userId: string) {
  const { rows } = await pool.query(`SELECT DISTINCT account_id FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND gap AND status IN ('pending','wait')
    AND occurred_at BETWEEN '2026-12-30T16:00:00Z' AND '2026-12-30T16:30:00Z'`, [userId]);
  for (const r of rows) await markMoves(userId, String(r.account_id));
}
