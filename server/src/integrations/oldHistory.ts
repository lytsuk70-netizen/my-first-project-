/**
 * The history of «Деньги ОК» (Юрій, 23.12: what is already in «Гроші ОК» stays as it is; everything older comes from «Деньги ОК»).
 *  - only operations dated before the app's own first day are taken, so nothing entered in the app is touched or doubled;
 *  - today's balances do not move: each account's opening balance goes back by exactly what the old operations add,
 *    and the whole import is rolled back if any balance came out different;
 *  - old rows are marked (own_tx.source = 'dengi-ok', ids do_… / dt_…): they never go to TALKO, do not reorder the icons,
 *    travel in Drive copies as one compact block, and can be taken out again with one tap.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import type pg from 'pg';
import { pool, withTx } from '../db.js';
import { IntegrationError } from './http.js';

export const OLD = 'dengi-ok';
/** The app's own books begin here; its opening balances are those of this morning. */
export const FIRST_DAY = '2026-11-17';

type Json = Record<string, any>;
/** [id, 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM', 0 expense / 1 income, amount, account index, category index or -1, comment] */
type TxRow = [string, string, 0 | 1, string, number, number, string];
/** [id, date, amount, amount received in the other currency or null, from index, to index, comment] */
type TrRow = [string, string, string, string | null, number, number, string];
export interface OldFile {
  app: 'Гроші ОК'; kind: 'old-history'; version: 1;
  accounts: Array<{ id: string; name: string; currency: string; type?: string; create?: boolean }>;
  categories: Array<{ id: string; name: string; type: 'income' | 'expense'; archive?: boolean }>;
  tx: TxRow[]; transfers: TrRow[];
}

const norm = (s: string) => s.toLowerCase().replace(/[’ʼ`]/g, "'").replace(/\s+/g, ' ').trim();
const AMOUNT = /^\d+(\.\d{1,2})?$/;
const STAMP = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/;

export function checkFile(f: any): OldFile {
  const bad = (why: string) => new IntegrationError('Файл історії пошкоджений: ' + why, 400);
  if (f?.app !== 'Гроші ОК' || f?.kind !== 'old-history' || f.version !== 1) throw new IntegrationError('Це не файл історії «Деньги ОК»', 400);
  if (![f.accounts, f.categories, f.tx, f.transfers].every(Array.isArray)) throw bad('немає списків');
  const acc = (i: unknown) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < f.accounts.length;
  const ids = new Set<string>();
  for (const r of [...f.tx, ...f.transfers]) {
    if (!/^(do|dt)_\d+$/.test(String(r[0])) || ids.has(r[0])) throw bad('номер ' + r[0]);
    ids.add(r[0]);
    if (!STAMP.test(String(r[1]))) throw bad('дата ' + r[1]);
  }
  for (const r of f.tx) if ((r[2] !== 0 && r[2] !== 1) || !AMOUNT.test(String(r[3])) || !acc(r[4]) || !(r[5] === -1 || f.categories[r[5]])) throw bad('операція ' + r[0]);
  for (const r of f.transfers) if (!AMOUNT.test(String(r[2])) || !(r[3] === null || AMOUNT.test(String(r[3]))) || !acc(r[4]) || !acc(r[5]) || r[4] === r[5]) throw bad('переказ ' + r[0]);
  return f as OldFile;
}

const BALANCES = `SELECT a.id, a.name, a.currency, (a.opening_balance
  + COALESCE((SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) FROM own_tx t WHERE t.user_id = a.user_id AND t.account_id = a.id AND t.deleted_at IS NULL AND NOT t.no_cash), 0)
  + COALESCE((SELECT sum(COALESCE(r.amount_to, r.amount)) FROM own_transfers r WHERE r.user_id = a.user_id AND r.to_account_id = a.id AND r.deleted_at IS NULL), 0)
  - COALESCE((SELECT sum(r.amount) FROM own_transfers r WHERE r.user_id = a.user_id AND r.from_account_id = a.id AND r.deleted_at IS NULL), 0)) AS balance
  FROM own_accounts a WHERE a.user_id = $1 ORDER BY a.sort, a.name`;
async function balances(c: pg.PoolClient, userId: string) {
  return (await c.query(BALANCES, [userId])).rows.map((r: any) => ({ id: String(r.id), name: String(r.name), currency: String(r.currency), balance: Number(r.balance).toFixed(2) }));
}

/** Writes the rows (ids already there are left alone) and returns how many were new and what they add to each account. */
async function insertRows(c: pg.PoolClient, userId: string, tx: Json[], transfers: Json[]) {
  const effect = new Map<string, number>(); // cents
  const add = (id: string, v: number) => effect.set(id, (effect.get(id) ?? 0) + Math.round(v * 100));
  let n = 0; let m = 0;
  const at = "((r.d || ' ' || COALESCE(r.t, '00:00'))::timestamp AT TIME ZONE 'Europe/Kyiv')";
  for (let i = 0; i < tx.length; i += 4000) {
    const part = JSON.stringify(tx.slice(i, i + 4000));
    const { rows } = await c.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, account_id, category_id, description, op_date, source, created_at)
      SELECT $1, r.id, r.type, r.amount, r.currency, r.account, r.category, r.note, r.d::date, '${OLD}', ${at}
      FROM jsonb_to_recordset($2::jsonb) AS r(id text, type text, amount numeric, currency text, account text, category text, note text, d text, t text)
      ON CONFLICT DO NOTHING RETURNING account_id, type, amount`, [userId, part]);
    n += rows.length;
    for (const r of rows) add(r.account_id, r.type === 'income' ? Number(r.amount) : -Number(r.amount));
    await c.query(`INSERT INTO talko_tx_time (user_id, talko_id, at) SELECT $1, r.id, ${at}
      FROM jsonb_to_recordset($2::jsonb) AS r(id text, d text, t text) WHERE r.t IS NOT NULL ON CONFLICT DO NOTHING`, [userId, part]);
  }
  for (let i = 0; i < transfers.length; i += 4000) {
    const { rows } = await c.query(`INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, amount_to, description, op_date, created_at)
      SELECT $1, r.id, r.a, r.b, r.amount, r.amount_to, r.note, r.d::date, ${at}
      FROM jsonb_to_recordset($2::jsonb) AS r(id text, a text, b text, amount numeric, amount_to numeric, note text, d text, t text)
      ON CONFLICT DO NOTHING RETURNING from_account_id, to_account_id, amount, amount_to`, [userId, JSON.stringify(transfers.slice(i, i + 4000))]);
    m += rows.length;
    for (const r of rows) { add(r.from_account_id, -Number(r.amount)); add(r.to_account_id, Number(r.amount_to ?? r.amount)); }
  }
  return { n, m, effect };
}

const split = (s: string) => ({ d: s.slice(0, 10), t: s.length > 10 ? s.slice(11) : null });

class DryRun extends Error { constructor(public result: Json) { super('dry run'); } }

/** apply = false: the very same work, then everything is rolled back — the preview shows real figures. */
export async function importOld(userId: string, input: unknown, apply: boolean) {
  const f = checkFile(input);
  try {
    return await withTx(async (c) => {
      const accs = (await c.query('SELECT id, name, currency, hidden FROM own_accounts WHERE user_id = $1 FOR UPDATE', [userId])).rows;
      if (!accs.length) throw new IntegrationError('У застосунку ще немає рахунків', 409);
      const before = await balances(c, userId);

      const problems: string[] = []; const created: string[] = []; const archived: string[] = [];
      const accId: string[] = [];
      for (const a of f.accounts) {
        const hit = accs.find((x: any) => x.id === a.id) ?? accs.find((x: any) => norm(x.name) === norm(a.name) && x.currency === a.currency);
        if (hit && hit.currency !== a.currency) problems.push(`рахунок «${a.name}»: інша валюта`);
        if (!hit && a.create) {
          await c.query('INSERT INTO own_accounts (user_id, id, name, type, currency, opening_balance, sort) VALUES ($1,$2,$3,$4,$5,0,(SELECT COALESCE(max(sort),0) + 1 FROM own_accounts WHERE user_id = $1))',
            [userId, a.id, a.name, a.type ?? 'other', a.currency]);
          created.push(a.name);
        } else if (!hit) problems.push(`немає рахунку «${a.name}»`);
        accId.push(hit ? String(hit.id) : a.id);
      }
      const cats = (await c.query('SELECT id, name, type FROM own_categories WHERE user_id = $1 AND NOT deleted', [userId])).rows;
      const catId: Array<string | null> = [];
      for (const k of f.categories) {
        const hit = cats.find((x: any) => x.id === k.id && x.type === k.type) ?? cats.find((x: any) => norm(x.name) === norm(k.name) && x.type === k.type);
        if (!hit && k.archive) { // a category no longer used: it comes straight into the archive
          await c.query('INSERT INTO own_categories (user_id, id, name, type, archived) VALUES ($1,$2,$3,$4,true)', [userId, k.id, k.name, k.type]);
          archived.push(k.name);
        } else if (!hit) problems.push(`немає статті «${k.name}»`);
        catId.push(hit ? String(hit.id) : k.archive ? k.id : null);
      }
      if (problems.length) throw new IntegrationError('Не перенесено: ' + problems.join('; '), 409);

      // anything of these days already entered in the app stays, and its twin from the old app is not written
      const have = new Map<string, number>();
      const key = (...x: unknown[]) => x.join('|');
      const cents = (v: unknown) => Math.round(Number(v) * 100);
      const mark = (k: string) => have.set(k, (have.get(k) ?? 0) + 1);
      const taken = (k: string) => { const n = have.get(k) ?? 0; if (n) have.set(k, n - 1); return n > 0; };
      for (const r of (await c.query('SELECT type, amount, account_id, op_date FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND NOT no_cash AND source <> $2 AND op_date < $3', [userId, OLD, FIRST_DAY])).rows) mark(key(r.type, r.account_id, cents(r.amount), r.op_date));
      for (const r of (await c.query("SELECT amount, from_account_id, to_account_id, op_date FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL AND id NOT LIKE 'dt\\_%' AND op_date < $2", [userId, FIRST_DAY])).rows) mark(key('tr', r.from_account_id, r.to_account_id, cents(r.amount), r.op_date));
      let later = 0; let twins = 0;
      const keep = (date: string, k: string) => { if (date.slice(0, 10) >= FIRST_DAY) { later++; return false; } if (taken(k)) { twins++; return false; } return true; };

      const tx = f.tx.filter((r) => keep(r[1], key(r[2] ? 'income' : 'expense', accId[r[4]], cents(r[3]), r[1].slice(0, 10))))
        .map((r) => ({ id: r[0], ...split(r[1]), type: r[2] ? 'income' : 'expense', amount: r[3], currency: f.accounts[r[4]].currency, account: accId[r[4]], category: r[5] < 0 ? null : catId[r[5]], note: r[6] ?? '' }));
      const trs = f.transfers.filter((r) => keep(r[1], key('tr', accId[r[4]], accId[r[5]], cents(r[2]), r[1].slice(0, 10))))
        .map((r) => ({ id: r[0], ...split(r[1]), a: accId[r[4]], b: accId[r[5]], amount: r[2], amount_to: r[3], note: r[6] ?? '' }));
      const { n, m, effect } = await insertRows(c, userId, tx, trs);
      for (const [id, v] of effect) if (v) await c.query('UPDATE own_accounts SET opening_balance = opening_balance - $3::numeric WHERE user_id = $1 AND id = $2', [userId, id, (v / 100).toFixed(2)]);

      const after = await balances(c, userId);
      for (const a of after) {
        const b = before.find((x) => x.id === a.id)?.balance ?? '0.00';
        if (Number(b) !== Number(a.balance)) throw new IntegrationError(`Не перенесено: змінився б залишок «${a.name}» (${b} → ${a.balance})`, 409);
      }
      const years: Record<string, number> = {};
      for (const r of tx) years[r.d.slice(0, 4)] = (years[r.d.slice(0, 4)] ?? 0) + 1;
      const result = { ok: true, applied: apply, operations: n, transfers: m, already: tx.length + trs.length - n - m, twins, later, created, archived, years, balances: after };
      if (!apply) throw new DryRun(result);
      return result;
    });
  } catch (e) {
    if (e instanceof DryRun) return e.result;
    throw e;
  }
}

export async function oldStatus(userId: string) {
  const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM own_tx WHERE user_id = $1 AND source = $2 AND deleted_at IS NULL) AS operations,
    (SELECT count(*)::int FROM own_transfers WHERE user_id = $1 AND id LIKE 'dt\\_%' AND deleted_at IS NULL) AS transfers`, [userId, OLD]);
  return rows[0] as { operations: number; transfers: number };
}

/** Takes the old history out again; the balances stay the same here too. */
export async function removeOld(userId: string) {
  return withTx(async (c) => {
    await c.query('SELECT 1 FROM own_accounts WHERE user_id = $1 FOR UPDATE', [userId]);
    const before = new Map((await balances(c, userId)).map((b) => [b.id, b.balance]));
    const files = await c.query("SELECT 1 FROM talko_tx_files WHERE user_id = $1 AND talko_id ~ '^d[ot]_' LIMIT 1", [userId]);
    if (files.rowCount) throw new IntegrationError('До старих записів уже додано фото чи файли — прибрати історію можна лише після їх видалення', 409);
    const a = await c.query('DELETE FROM own_tx WHERE user_id = $1 AND source = $2', [userId, OLD]);
    const b = await c.query("DELETE FROM own_transfers WHERE user_id = $1 AND id LIKE 'dt\\_%'", [userId]);
    await c.query("DELETE FROM talko_tx_time WHERE user_id = $1 AND talko_id LIKE 'do\\_%'", [userId]);
    for (const x of await balances(c, userId)) {
      const d = Number(before.get(x.id)) - Number(x.balance);
      if (d) await c.query('UPDATE own_accounts SET opening_balance = opening_balance + $3::numeric WHERE user_id = $1 AND id = $2', [userId, x.id, d.toFixed(2)]);
    }
    // accounts and archived categories that existed only for the old history
    await c.query(`DELETE FROM own_accounts a WHERE a.user_id = $1 AND a.id LIKE 'old\\_%' AND NOT EXISTS (SELECT 1 FROM own_tx t WHERE t.user_id = a.user_id AND t.account_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM own_transfers r WHERE r.user_id = a.user_id AND a.id IN (r.from_account_id, r.to_account_id))`, [userId]);
    await c.query("DELETE FROM own_categories k WHERE k.user_id = $1 AND k.archived AND k.id LIKE 'old\\_%' AND NOT EXISTS (SELECT 1 FROM own_tx t WHERE t.user_id = k.user_id AND t.category_id = k.id)", [userId]);
    return { ok: true, operations: a.rowCount ?? 0, transfers: b.rowCount ?? 0 };
  });
}

// ---------- Drive copies ----------
const packed = new Map<string, { sum: string; z: string; operations: number; transfers: number }>();

/** The old history for a Drive copy: gzip + base64. Read from the database only when it changed (the free database counts traffic). */
export async function packOld(userId: string) {
  const { rows: [s] } = await pool.query(`SELECT
    (SELECT md5(COALESCE(string_agg(md5(concat_ws('|', id, type, amount, account_id, category_id, description, op_date)), '' ORDER BY id), '')) FROM own_tx WHERE user_id = $1 AND source = $2 AND deleted_at IS NULL)
    || (SELECT md5(COALESCE(string_agg(md5(concat_ws('|', id, from_account_id, to_account_id, amount, amount_to, description, op_date)), '' ORDER BY id), '')) FROM own_transfers WHERE user_id = $1 AND id LIKE 'dt\\_%' AND deleted_at IS NULL)
    || (SELECT md5(COALESCE(string_agg(talko_id || at::text, '' ORDER BY talko_id), '')) FROM talko_tx_time WHERE user_id = $1 AND talko_id LIKE 'do\\_%') AS sum`, [userId, OLD]);
  const hit = packed.get(userId);
  if (hit && hit.sum === s.sum) return hit;
  const tx = (await pool.query(`SELECT t.id, t.type, t.amount::text, t.currency, t.account_id AS account, t.category_id AS category, t.description AS note, to_char(t.op_date, 'YYYY-MM-DD') AS d,
      to_char(m.at AT TIME ZONE 'Europe/Kyiv', 'HH24:MI') AS t
    FROM own_tx t LEFT JOIN talko_tx_time m ON m.user_id = t.user_id AND m.talko_id = t.id WHERE t.user_id = $1 AND t.source = $2 AND t.deleted_at IS NULL ORDER BY t.id`, [userId, OLD])).rows;
  const transfers = (await pool.query(`SELECT id, from_account_id AS a, to_account_id AS b, amount::text, amount_to::text, description AS note, to_char(op_date, 'YYYY-MM-DD') AS d,
      to_char(created_at AT TIME ZONE 'Europe/Kyiv', 'HH24:MI') AS t FROM own_transfers WHERE user_id = $1 AND id LIKE 'dt\\_%' AND deleted_at IS NULL ORDER BY id`, [userId])).rows;
  const z = gzipSync(JSON.stringify({ tx, transfers }), { level: 9 }).toString('base64');
  const v = { sum: String(s.sum), z, operations: tx.length, transfers: transfers.length };
  packed.set(userId, v);
  return v;
}

/** Puts the block of a Drive copy back (the copy's opening balances already allow for it). */
export async function unpackOld(c: pg.PoolClient, userId: string, z: string) {
  const { tx, transfers } = JSON.parse(gunzipSync(Buffer.from(z, 'base64'), { maxOutputLength: 200_000_000 }).toString('utf8'));
  const { n, m } = await insertRows(c, userId, tx, transfers);
  return { operations: n, transfers: m };
}
