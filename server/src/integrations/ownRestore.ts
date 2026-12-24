/**
 * Rebuild the app's own books from a Google Drive copy (backup.ts build()) into an EMPTY database.
 * 20.12: the free Neon database ran out of its monthly hours (code 53000); a new free database is filled from
 * the last copy. Only allowed while this user's books are empty, so it can never overwrite or double real data.
 */
import { withTx, pool } from '../db.js';
import { IntegrationError } from './http.js';
import * as OWN from './own.js';
import { unpackOld } from './oldHistory.js';

type Json = Record<string, any>;

// projects the copy points to (the copy has their ids only); names as in TALKO
const PROJECTS: Record<string, string> = {
  N02sTQRPWW2pNeIg7Sky: 'ПВ-5',
  gS3t3gabbj5oeTe0KgQe: 'ПВ-3',
  Ei1PIkrjLmMWBqFPCzne: 'ФОП Луцюк ЮП',
};

/** The old BAS ПВ-5 history moves no money (own_tx.no_cash); the copy marks it only by id and date. */
const isHistory = (t: Json) => String(t.id).startsWith('fin_') && String(t.localDate) < '2026-11-17';
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v).replace(/\s/g, '').replace(',', '.'));

export async function restoreFromCopy(userId: string, b: Json) {
  if (b?.app !== 'Гроші ОК' || b?.kind !== 'backup') throw new IntegrationError('Це не копія «Гроші ОК»', 400);
  const accounts: Json[] = b.accounts?.accounts ?? [];
  const cats: Json[] = b.categories ?? [];
  const txs: Json[] = b.transactions ?? [];
  const trs: Json[] = b.transfers ?? [];
  if (!accounts.length || !txs.length) throw new IntegrationError('У копії немає рахунків або операцій', 400);
  if (b.transactionsComplete === false) throw new IntegrationError('Копія неповна (не всі операції)', 400);

  const have = (await pool.query('SELECT (SELECT count(*) FROM own_tx WHERE user_id = $1)::int + (SELECT count(*) FROM own_accounts WHERE user_id = $1)::int AS n', [userId])).rows[0].n;
  if (have > 0) throw new IntegrationError('У застосунку вже є дані — відновлення можливе лише в порожню базу', 409);

  const accIds = new Set(accounts.map((a) => String(a.id)));
  const report = await withTx(async (c) => {
    let i = 0;
    for (const a of accounts) {
      await c.query('INSERT INTO own_accounts (user_id, id, name, type, currency, opening_balance, sort, archived) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [userId, String(a.id), String(a.name), String(a.type ?? 'other'), String(a.currency ?? 'UAH'), num(a.initialBalance) ?? '0', i++, a.archived === true]);
    }
    for (const k of cats) {
      await c.query('INSERT INTO own_categories (user_id, id, name, type, parent_id, archived) VALUES ($1,$2,$3,$4,$5,$6)',
        [userId, String(k.id), String(k.name), String(k.type), k.parentId ? String(k.parentId) : null, k.archived === true]);
    }
    const projects = new Set(txs.map((t) => t.projectId).filter(Boolean).map(String));
    for (const p of projects) await c.query('INSERT INTO own_projects (user_id, id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, p, PROJECTS[p] ?? p]);
    // the copy lists the newest first; created_at keeps that order inside a day
    const base = Date.now();
    let n = 0; let hist = 0;
    for (const t of txs) {
      if (!accIds.has(String(t.accountId))) continue;
      const h = isHistory(t); if (h) hist++;
      await c.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, amount_base, account_id, category_id, project_id, description, counterparty, op_date, source, created_at, no_cash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [userId, String(t.id), t.type === 'income' ? 'income' : 'expense', num(t.amount), String(t.currency ?? 'UAH'), t.currency === 'UAH' ? null : num(t.amountBase),
          String(t.accountId), t.categoryId ? String(t.categoryId) : null, t.projectId ? String(t.projectId) : null, String(t.comment ?? ''), String(t.counterparty ?? ''),
          String(t.localDate).slice(0, 10), String(t.source || 'app'), new Date(base - n * 1000), h]);
      n++;
    }
    let m = 0;
    for (const r of trs) {
      if (!accIds.has(String(r.fromAccountId)) || !accIds.has(String(r.toAccountId))) continue;
      const sameCur = r.currency === r.currencyTo;
      await c.query(`INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, amount_to, description, op_date, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [userId, String(r.id), String(r.fromAccountId), String(r.toAccountId), num(r.amount), sameCur ? null : num(r.amountTo), String(r.description ?? ''),
          String(r.date).slice(0, 10), new Date(base - m * 1000)]);
      m++;
    }
    // the history taken from «Деньги ОК» travels as one packed block
    if (b.oldHistory?.gzip) { const o = await unpackOld(c, userId, b.oldHistory.gzip); n += o.operations; m += o.transfers; }
    // what the bot and the screens lean on
    for (const r of b.payeeRules ?? []) await c.query('INSERT INTO payee_rules (user_id, key, type, category_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [userId, r.key, r.type, r.category_id]);
    for (const r of b.times ?? []) await c.query('INSERT INTO talko_tx_time (user_id, talko_id, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, r.talko_id, r.at]);
    for (const r of b.transferLog ?? []) {
      await c.query('INSERT INTO talko_transfer_log (user_id, talko_id, from_account_id, to_account_id, amount, amount_to, description, op_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [userId, r.talko_id, r.from_account_id, r.to_account_id, r.amount, r.amount_to, r.description ?? '', r.op_date]);
    }
    // bank notices of the last 60 days: they keep the bot from recording a payment twice (no Telegram message ids in the copy)
    for (const r of b.bankInbox ?? []) {
      await c.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, type, amount, currency, merchant, occurred_at, account_id, category_id, status, talko_id)
        VALUES ($1,'restored',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
        [userId, -Number(r.id), r.raw, r.type, r.amount, r.currency, r.merchant ?? '', r.occurred_at, r.account_id, r.category_id, r.status, r.talko_id]);
    }
    // photos and scans kept in the app's database (same ids: the operations point to them as own:<id>)
    let files = 0;
    for (const f of b.ownFiles ?? []) {
      if (!f.data) continue;
      await c.query('INSERT INTO own_files (id, user_id, name, content_type, data) VALUES ($1,$2,$3,$4,$5)', [f.id, userId, f.name, f.content_type, Buffer.from(String(f.data), 'base64')]);
      files++;
    }
    await c.query("SELECT setval(pg_get_serial_sequence('own_files', 'id'), GREATEST((SELECT COALESCE(max(id), 1) FROM own_files), 1))");
    for (const f of b.files ?? []) {
      await c.query('INSERT INTO talko_tx_files (user_id, talko_id, name, url, content_type, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [userId, f.talko_id, f.name, f.url, f.content_type ?? '', f.created_at ?? new Date()]);
    }
    if (b.voiceLearn && Object.keys(b.voiceLearn).length) {
      await c.query('INSERT INTO voice_learn (user_id, data) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data', [userId, b.voiceLearn]).catch(() => {});
    }
    await c.query("INSERT INTO own_mode (user_id, enabled, imported_at, report) VALUES ($1, true, now(), $2) ON CONFLICT (user_id) DO UPDATE SET enabled = true, imported_at = now(), report = EXCLUDED.report",
      [userId, { restoredFrom: b.createdAt, operations: n, transfers: m }]);
    await c.query("UPDATE settings SET data_source = 'talko' WHERE user_id = $1", [userId]);
    return { accounts: accounts.length, categories: cats.length, operations: n, history: hist, transfers: m, files };
  });

  // every balance must come out exactly as in the copy
  OWN.forgetMode(userId);
  const { accounts: own } = await OWN.accounts(userId, true) as any;
  const bad: string[] = [];
  for (const a of accounts) {
    const got = (own as Json[]).find((x) => x.id === a.id);
    if (!got || Number(num(got.balance)) !== Number(num(a.balance))) bad.push(`${a.name}: у копії ${a.balance}, вийшло ${got?.balance ?? '—'}`);
  }
  return { ok: bad.length === 0, ...report, from: b.createdAt, mismatches: bad };
}
