/**
 * monobank → «Гроші ОК» without TALKO: the user pastes a personal API token (api.monobank.ua) in the app once;
 * we register a webhook, and every card payment goes through the same path as a Приват notice
 * (payee rules, duplicate check, bot message with category buttons). The token is kept encrypted.
 */
import { randomBytes } from 'node:crypto';
import { pool } from '../db.js';
import { encrypt, decrypt } from '../secrets.js';
import { http, IntegrationError } from './http.js';
import * as OWN from './own.js';
import { handleMono, pairTransfers, notifyOwners } from './bankTelegram.js';
import { noteMono, checkBalances } from './balanceCheck.js';

/** card → credit limit and a short name, from the last client-info: a card's own money = balance − credit limit. */
const cardInfo = new Map<string, { limit: number; label: string }>();
function learnCards(info: any) {
  for (const a of info?.accounts ?? []) {
    const pan = String((a.maskedPan ?? [])[0] ?? '');
    cardInfo.set(String(a.id), { limit: Number(a.creditLimit ?? 0), label: `monobank ${String(a.type ?? '').toLowerCase() === 'fop' ? 'ФОП' : 'картка'}${pan ? ' *' + pan.slice(-4) : ''}` });
  }
}
/** the balance after a payment (webhook or statement line), for the balance check */
function noteItem(userId: string, accountId: string, card: string, it: any) {
  const c = cardInfo.get(String(card));
  if (!c || typeof it?.balance !== 'number') return;
  noteMono(userId, accountId, String(card), c.label, (it.balance - c.limit) / 100, Number(it.time) * 1000);
}

const API = 'https://api.monobank.ua';

async function mono(token: string, path: string, init?: { method?: string; body?: string }) {
  const res = await http(API + path, { method: init?.method ?? 'GET', headers: { 'X-Token': token, 'Content-Type': 'application/json' }, body: init?.body });
  if (res.status === 429) throw new IntegrationError('monobank: забагато запитів, спробуйте за хвилину', 429);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new IntegrationError(`monobank: ${body.errorDescription ?? 'HTTP ' + res.status}`, res.status);
  }
  const t = await res.text();
  return t ? JSON.parse(t) : {};
}

/** The app account the Mono card money goes to: «Моно» in hryvnias. */
async function monoAccount(userId: string): Promise<{ id: string; name: string }> {
  const { accounts } = await OWN.accounts(userId) as any;
  const a = accounts.find((x: any) => x.currency === 'UAH' && /^моно$/i.test(String(x.name).trim()))
    ?? accounts.find((x: any) => x.currency === 'UAH' && /моно|mono/i.test(String(x.name)) && !/деп/i.test(String(x.name)));
  if (!a) throw new IntegrationError('У застосунку немає рахунку «Моно» в гривнях', 400);
  return { id: String(a.id), name: String(a.name) };
}

/** 26.12 Юрій «гроші зайшли на рахунок моно ФОП Луцюк, навіщо записав на мій рахунок моно»: the Mono ФОП account → app «ФОП». */
async function fopAccount(userId: string): Promise<string | null> {
  const { accounts } = await OWN.accounts(userId) as any;
  const a = accounts.find((x: any) => x.currency === 'UAH' && /^фоп$/i.test(String(x.name).trim()))
    ?? accounts.find((x: any) => x.currency === 'UAH' && /фоп/i.test(String(x.name)));
  return a ? String(a.id) : null;
}
const fopIds = (info: any): string[] => (info?.accounts ?? []).filter((a: any) => a.currencyCode === 980 && String(a.type ?? '').toLowerCase() === 'fop').map((a: any) => String(a.id));
/** The app account for one Mono card: «ФОП» for the ФОП account, otherwise «Моно». */
async function accountFor(userId: string, card: string, monoAcc: string, fop: string[]): Promise<string> {
  if (!fop.includes(String(card))) return monoAcc;
  return (await fopAccount(userId)) ?? monoAcc;
}

export async function connect(userId: string, token: string, baseUrl: string) {
  token = token.trim();
  const info = await mono(token, '/personal/client-info');
  const cards: string[] = (info.accounts ?? []).filter((a: any) => a.currencyCode === 980).map((a: any) => String(a.id));
  if (!cards.length) throw new IntegrationError('monobank: не знайдено гривневих карток', 400);
  const acc = await monoAccount(userId);
  const old = (await pool.query('SELECT hook_key FROM mono_hooks WHERE user_id = $1', [userId])).rows[0];
  const key = old?.hook_key ?? randomBytes(18).toString('base64url');
  const fop = fopIds(info);
  await pool.query(`INSERT INTO mono_hooks (user_id, token_enc, hook_key, account_id, cards, fop_cards, last_error, updated_at) VALUES ($1,$2,$3,$4,$5,$6,NULL,now())
    ON CONFLICT (user_id) DO UPDATE SET token_enc = $2, account_id = $4, cards = $5, fop_cards = $6, last_error = NULL, updated_at = now()`,
    [userId, encrypt(token), key, acc.id, JSON.stringify(cards), JSON.stringify(fop)]);
  await mono(token, '/personal/webhook', { method: 'POST', body: JSON.stringify({ webHookUrl: `${baseUrl}/api/hooks/mono/${key}` }) });
  // payments made before the connection (last 2 days) come through the statement; duplicates are skipped there
  catchUp(userId, token, cards, acc.id, fop).catch((e) => pool.query('UPDATE mono_hooks SET last_error = $2 WHERE user_id = $1', [userId, String(e?.message ?? e).slice(0, 300)]));
  return { ok: true, account: acc.name, cards: cards.length, name: info.name ?? null };
}

async function catchUp(userId: string, token: string, cards: string[], accountId: string, fop: string[]) {
  const from = Math.floor((Date.now() - 2 * 86400_000) / 1000);
  for (let i = 0; i < cards.length; i++) {
    if (i) await new Promise((r) => setTimeout(r, 61_000)); // the API allows one statement request a minute
    const items: any[] = await mono(token, `/personal/statement/${cards[i]}/${from}`);
    const acc = await accountFor(userId, cards[i], accountId, fop);
    for (const it of items.sort((a, b) => a.time - b.time)) await handleMono(userId, acc, it);
  }
}

export async function status(userId: string) {
  const r = (await pool.query('SELECT account_id, cards, last_event, last_error, updated_at FROM mono_hooks WHERE user_id = $1', [userId])).rows[0];
  if (!r) return { connected: false };
  return { connected: true, cards: (r.cards ?? []).length, cardIds: (r.cards ?? []).map((c: string) => ({ id: c, label: cardInfo.get(c)?.label })), lastEvent: r.last_event, lastError: r.last_error, since: r.updated_at };
}

export async function disconnect(userId: string) {
  const r = (await pool.query('SELECT token_enc FROM mono_hooks WHERE user_id = $1', [userId])).rows[0];
  if (r) await mono(decrypt(r.token_enc), '/personal/webhook', { method: 'POST', body: JSON.stringify({ webHookUrl: '' }) }).catch(() => {});
  await pool.query('DELETE FROM mono_hooks WHERE user_id = $1', [userId]);
  return { ok: true };
}

/** 27.12: read-only — one card's statement with the balance after each operation (bank's own figures), to find where the
 *  app and the bank part. Never writes anything. Mono allows one statement request a minute. */
export async function statementView(userId: string, card: string, days: number) {
  const h = (await pool.query('SELECT token_enc, cards FROM mono_hooks WHERE user_id = $1', [userId])).rows[0];
  if (!h || !(h.cards ?? []).includes(card)) return { error: 'немає такої картки' };
  const from = Math.floor(Date.now() / 1000) - Math.min(31, Math.max(1, days)) * 86400;
  const items: any[] = await mono(decrypt(h.token_enc), `/personal/statement/${card}/${from}`);
  const lim = cardInfo.get(card)?.limit ?? 0;
  return { card, label: cardInfo.get(card)?.label, items: items.map((it) => ({ time: it.time, amount: it.amount / 100, balance: (it.balance - lim) / 100, description: it.description, comment: it.comment ?? '' })) };
}

/** monobank POSTs {type:"StatementItem", data:{account, statementItem}}; unknown keys and other cards are ignored. */
export async function onEvent(key: string, body: any) {
  if (body?.type !== 'StatementItem' || !body?.data?.statementItem) return;
  const h = (await pool.query('SELECT user_id, account_id, cards, fop_cards FROM mono_hooks WHERE hook_key = $1', [key])).rows[0];
  if (!h) return;
  if (!(h.cards ?? []).includes(String(body.data.account))) return;
  await pool.query('UPDATE mono_hooks SET last_event = now() WHERE user_id = $1', [h.user_id]);
  seen.add(String(body.data.statementItem.id));
  const acc = await accountFor(h.user_id, String(body.data.account), h.account_id, h.fop_cards ?? []);
  noteItem(h.user_id, acc, String(body.data.account), body.data.statementItem);
  await handleMono(h.user_id, acc, body.data.statementItem);
}

/** Mono operations already handled since this start (webhook or statement): a later round skips them without the database. */
const seen = new Set<string>();
const BASE = () => (process.env.RENDER_EXTERNAL_URL || 'https://groshi-ok.onrender.com').replace(/\/$/, '');

/**
 * After every server start (deploys too) and then every 2 hours (27.12 Юрій «щоб усі платежі приходили вчасно, без помилок»):
 * - monobank stops sending to a webhook that failed a few times (e.g. while the server restarted): the address is
 *   checked and set again if it is gone, and the bot says so;
 * - the last 2 days of each card are read: a payment whose webhook never came is processed now (the bot tells that it
 *   came late), IBANs missing on saved rows are filled in, waiting transfers are paired again.
 */
export async function backfillIbans() { return monoRound(true); }
export function startMonoWatch() {
  setInterval(() => monoRound(false).catch((e) => console.error('[mono] round', e?.message ?? e)), 2 * 3600_000).unref();
}
async function monoRound(first: boolean) {
  const { rows } = await pool.query('SELECT user_id, token_enc, cards, account_id, fop_cards, hook_key FROM mono_hooks');
  for (const h of rows) {
    const token = decrypt(h.token_enc);
    const notes: string[] = [];
    // which card is the ФОП account (connections made before 26.12 don't know it yet), and is the webhook still there
    let fop: string[] = h.fop_cards ?? [];
    const info = await mono(token, '/personal/client-info').catch((e) => { console.error('[mono] client-info', e?.message ?? e); return null; });
    if (info) {
      fop = fopIds(info);
      learnCards(info);
      for (const a of info.accounts ?? []) if (a.currencyCode === 980 && (h.cards ?? []).includes(String(a.id)))
        noteMono(h.user_id, await accountFor(h.user_id, String(a.id), h.account_id, fop), String(a.id), cardInfo.get(String(a.id))!.label, (Number(a.balance) - Number(a.creditLimit ?? 0)) / 100, Date.now());
      if (first) await pool.query('UPDATE mono_hooks SET fop_cards = $2 WHERE user_id = $1', [h.user_id, JSON.stringify(fop)]);
      const want = `${BASE()}/api/hooks/mono/${h.hook_key}`;
      if (info.webHookUrl !== want) {
        await new Promise((r) => setTimeout(r, 61_000));
        const ok = await mono(token, '/personal/webhook', { method: 'POST', body: JSON.stringify({ webHookUrl: want }) }).then(() => true, (e) => { console.error('[mono] webhook', e?.message ?? e); return false; });
        notes.push(ok ? '🔧 monobank перестав надсилати платежі на сервер — підключив знову.' : '⚠️ monobank перестав надсилати платежі, а підключити знову не вдалося. Напишіть Claude.');
      }
    }
    await new Promise((r) => setTimeout(r, 61_000)); // monobank allows one request a minute
    const from = Math.floor((Date.now() - 2 * 86400_000) / 1000);
    let late = 0;
    for (let i = 0; i < (h.cards ?? []).length; i++) {
      if (i) await new Promise((r) => setTimeout(r, 61_000));
      const items: any[] = await mono(token, `/personal/statement/${h.cards[i]}/${from}`).catch((e) => { console.error('[mono] statement', e?.message ?? e); return []; });
      for (const it of items.sort((a, b) => a.time - b.time)) {
        const sid = String(it.id);
        if (!first && seen.has(sid)) continue;
        if (first && it.counterIban) {
          let k = 0; for (const ch of sid) k = (k * 31 + ch.charCodeAt(0)) % 9007199254740881;
          await pool.query("UPDATE bank_inbox SET counter_iban = $3 WHERE user_id = $1 AND chat_id = 'mono' AND msg_id = $2 AND counter_iban IS NULL",
            [h.user_id, k, String(it.counterIban).replace(/\s/g, '').toUpperCase()]);
        }
        const acc = await accountFor(h.user_id, h.cards[i], h.account_id, fop);
        const fresh = await handleMono(h.user_id, acc, it); // already saved → nothing happens
        seen.add(sid);
        if (fresh && Date.now() / 1000 - Number(it.time) > 600) late++;
      }
    }
    if (late) notes.push(`⏱ ${late} ${late === 1 ? 'платіж' : 'платежі(в)'} monobank не прийшли вчасно — знайшов у виписці й записав.`);
    if (first || late) {
      const m = await pairTransfers(h.user_id);
      notes.push(...[...new Set(m.values())].filter(Boolean));
    }
    if (notes.length) await notifyOwners(notes.join('\n'));
    await checkBalances(h.user_id, true).catch((e) => console.error('[balance]', e?.message ?? e));
  }
}
