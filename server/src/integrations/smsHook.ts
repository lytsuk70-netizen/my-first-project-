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
    await handleReady(userId, 'kredo', k, raw, p.at, { amount: p.amount, currency: p.currency, type: p.type, merchant: '', accountId: String(acc.id) });
  }
  return n;
}
