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
  return { connected: true, cards: (r.cards ?? []).length, lastEvent: r.last_event, lastError: r.last_error, since: r.updated_at };
}

export async function disconnect(userId: string) {
  const r = (await pool.query('SELECT token_enc FROM mono_hooks WHERE user_id = $1', [userId])).rows[0];
  if (r) await mono(decrypt(r.token_enc), '/personal/webhook', { method: 'POST', body: JSON.stringify({ webHookUrl: '' }) }).catch(() => {});
  await pool.query('DELETE FROM mono_hooks WHERE user_id = $1', [userId]);
  return { ok: true };
}

/** monobank POSTs {type:"StatementItem", data:{account, statementItem}}; unknown keys and other cards are ignored. */
export async function onEvent(key: string, body: any) {
  if (body?.type !== 'StatementItem' || !body?.data?.statementItem) return;
  const h = (await pool.query('SELECT user_id, account_id, cards, fop_cards FROM mono_hooks WHERE hook_key = $1', [key])).rows[0];
  if (!h) return;
  if (!(h.cards ?? []).includes(String(body.data.account))) return;
  await pool.query('UPDATE mono_hooks SET last_event = now() WHERE user_id = $1', [h.user_id]);
  await handleMono(h.user_id, await accountFor(h.user_id, String(body.data.account), h.account_id, h.fop_cards ?? []), body.data.statementItem);
}

/**
 * After every server start (deploys too): the last 2 days of each Mono card are read once. A payment whose webhook
 * came while the server was restarting is processed now (20.12: 3 ₴ Моно → Кредо was lost that way), IBANs missing on
 * saved rows are filled in, and waiting transfers are paired again — the bot sorts it out itself.
 */
export async function backfillIbans() {
  const { rows } = await pool.query('SELECT user_id, token_enc, cards, account_id, fop_cards FROM mono_hooks');
  for (const h of rows) {
    const token = decrypt(h.token_enc);
    // which card is the ФОП account (connections made before 26.12 don't know it yet)
    let fop: string[] = h.fop_cards ?? [];
    const info = await mono(token, '/personal/client-info').catch(() => null);
    if (info) { fop = fopIds(info); await pool.query('UPDATE mono_hooks SET fop_cards = $2 WHERE user_id = $1', [h.user_id, JSON.stringify(fop)]); }
    await new Promise((r) => setTimeout(r, 61_000)); // monobank allows one request a minute
    const from = Math.floor((Date.now() - 2 * 86400_000) / 1000);
    for (let i = 0; i < (h.cards ?? []).length; i++) {
      if (i) await new Promise((r) => setTimeout(r, 61_000));
      const items: any[] = await mono(token, `/personal/statement/${h.cards[i]}/${from}`).catch(() => []);
      for (const it of items.sort((a, b) => a.time - b.time)) {
        if (it.counterIban) {
          let k = 0; for (const ch of String(it.id)) k = (k * 31 + ch.charCodeAt(0)) % 9007199254740881;
          await pool.query("UPDATE bank_inbox SET counter_iban = $3 WHERE user_id = $1 AND chat_id = 'mono' AND msg_id = $2 AND counter_iban IS NULL",
            [h.user_id, k, String(it.counterIban).replace(/\s/g, '').toUpperCase()]);
        }
        await handleMono(h.user_id, await accountFor(h.user_id, h.cards[i], h.account_id, fop), it); // already saved → nothing happens
      }
    }
    const m = await pairTransfers(h.user_id);
    const lines = [...new Set(m.values())].filter(Boolean);
    if (lines.length) await notifyOwners(lines.join('\n'));
  }
}
