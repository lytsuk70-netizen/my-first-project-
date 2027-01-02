/**
 * The app's own books (Юрій, 13.12: «Прибери архів в Талько… архів тільки на Гугл та на телефоні у додатку»).
 * Same functions and answer shapes as talko.ts, so the app, the bot and the Drive backup work unchanged.
 * Ids of rows imported from TALKO are kept; new rows get their own ids.
 */
import { yearRates } from './fx.js';
import { randomBytes } from 'node:crypto';
import { pool } from '../db.js';
import { IntegrationError } from './http.js';

type Json = Record<string, any>;
const newId = (p: string) => p + '_' + Date.now().toString(36) + randomBytes(6).toString('hex');
const DEC: Record<string, number> = { JPY: 0, BTC: 8 };
const dec = (c: string) => DEC[c] ?? 2;
const money = (n: unknown, c: string) => { const v = Number(n ?? 0); return (Math.round(v * 10 ** dec(c)) / 10 ** dec(c)).toFixed(dec(c)); };
const kyivToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
const timeFromText = (text: string) => { const m = String(text).match(/(?:^|[\s(,])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };

const modeCache = new Map<string, { at: number; on: boolean }>();
/** Is this user on the app's own books? (cached briefly; switching clears it) */
export async function isOwn(userId: string): Promise<boolean> {
  const c = modeCache.get(userId);
  if (c && Date.now() - c.at < 6 * 3600_000) return c.on; // rarely changes; setOwn clears it (fewer DB wake-ups)
  const { rows } = await pool.query('SELECT enabled FROM own_mode WHERE user_id = $1', [userId]).catch(() => ({ rows: [] as any[] }));
  const on = !!rows[0]?.enabled;
  modeCache.set(userId, { at: Date.now(), on });
  return on;
}
/** Forget the cached mode (after a restore switched it on). */
export function forgetMode(userId: string) { modeCache.delete(userId); }
export async function setOwn(userId: string, on: boolean) {
  await pool.query('INSERT INTO own_mode (user_id, enabled) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled', [userId, on]);
  modeCache.delete(userId);
}

// ---------- reads ----------

/** Balance of every account = opening + incomes − expenses + transfers in − transfers out (exact decimals in SQL). */
async function balances(userId: string): Promise<Map<string, string>> {
  const { rows } = await pool.query(`
    SELECT a.id, (a.opening_balance
      + COALESCE((SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) FROM own_tx t WHERE t.user_id = a.user_id AND t.account_id = a.id AND t.deleted_at IS NULL AND NOT t.no_cash), 0)
      + COALESCE((SELECT sum(COALESCE(r.amount_to, r.amount)) FROM own_transfers r WHERE r.user_id = a.user_id AND r.to_account_id = a.id AND r.deleted_at IS NULL), 0)
      - COALESCE((SELECT sum(r.amount) FROM own_transfers r WHERE r.user_id = a.user_id AND r.from_account_id = a.id AND r.deleted_at IS NULL), 0))::text AS balance
    FROM own_accounts a WHERE a.user_id = $1`, [userId]);
  return new Map(rows.map((r: any) => [r.id, r.balance]));
}

/** Archived accounts come only when asked for; the money on them is then in the totals too. */
export async function accounts(userId: string, withArchive = false) {
  const [{ rows }, bal] = await Promise.all([
    pool.query('SELECT id, name, type, currency, opening_balance::text AS opening, archived FROM own_accounts WHERE user_id = $1 AND NOT hidden AND (NOT archived OR $2) ORDER BY sort, name', [userId, withArchive]),
    balances(userId),
  ]);
  const base = 'UAH';
  const sums = new Map<string, number>();
  for (const a of rows) sums.set(a.currency, (sums.get(a.currency) ?? 0) + Math.round(Number(bal.get(a.id) ?? 0) * 10 ** dec(a.currency)));
  const totalsByCurrency = Object.fromEntries([...sums.entries()].map(([c, v]) => [c, money(v / 10 ** dec(c), c)]));
  // the first day there is anything to show: the history's list of years and months goes back to it
  const first = (await pool.query("SELECT to_char(min(op_date), 'YYYY-MM-DD') AS d FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND NOT no_cash", [userId])).rows[0]?.d ?? null;
  return {
    firstDay: first, baseCurrency: base, totalsByCurrency,
    totalBase: [...sums.keys()].every((c) => c === base) ? (totalsByCurrency[base] ?? money(0, base)) : null,
    accounts: rows.map((a: any) => ({ id: a.id, name: a.name, type: a.type, currency: a.currency, balance: money(bal.get(a.id) ?? a.opening, a.currency), initialBalance: money(a.opening, a.currency), ...(a.archived ? { archived: true } : {}) })),
  };
}

/** Into the archive or back. Nothing else changes: operations, transfers and the balance stay. */
export async function archiveAccount(userId: string, id: string, archived: boolean) {
  const { rowCount } = await pool.query('UPDATE own_accounts SET archived = $3 WHERE user_id = $1 AND id = $2 AND NOT hidden', [userId, id, archived]);
  if (!rowCount) throw new IntegrationError('Рахунок не знайдено', 404);
  return { ok: true, id, archived };
}

export async function visibleAccountIds(userId: string): Promise<Set<string>> {
  const { rows } = await pool.query('SELECT id FROM own_accounts WHERE user_id = $1 AND NOT hidden', [userId]);
  return new Set(rows.map((r: any) => r.id));
}

/** Archived categories come only when asked for: the bot, voice and every picker work with the live ones. */
export async function categories(userId: string, withArchive = false) {
  // 19.12 Юрій: TALKO's own folders (built-in business categories, ids exp_…/inc_…) never appear in «Гроші ОК», also if an import brings them again
  const { rows } = await pool.query("SELECT id, name, type, parent_id, archived FROM own_categories WHERE user_id = $1 AND NOT deleted AND (NOT archived OR $2) AND id !~ '^(exp|inc)_' ORDER BY created_at, name", [userId, withArchive]);
  return rows.map((c: any) => ({ id: c.id, name: c.name, type: c.type, parentId: c.parent_id || null, ...(c.archived ? { archived: true } : {}) }));
}

export async function createCategory(userId: string, input: { name: string; type: 'income' | 'expense'; parentId?: string | null }) {
  const id = newId('cat');
  await pool.query('INSERT INTO own_categories (user_id, id, name, type, parent_id) VALUES ($1,$2,$3,$4,$5)', [userId, id, input.name, input.type, input.parentId ?? null]);
  return { id, result: { id } };
}

export async function updateCategory(userId: string, id: string, input: { parentId?: string | null; name?: string; archived?: boolean }, confirmationToken?: string) {
  if (!confirmationToken) return { status: 'needs_confirmation' as const, confirmationToken: 'dry-run-ok', preview: { categoryId: id, ...input } };
  if (input.parentId !== undefined && input.parentId === id) throw new IntegrationError('Статтю не можна покласти саму в себе', 400);
  if (input.archived) {
    const kids = await pool.query('SELECT 1 FROM own_categories WHERE user_id = $1 AND parent_id = $2 AND NOT deleted AND NOT archived LIMIT 1', [userId, id]);
    if (kids.rows.length) throw new IntegrationError('У папці є статті — спершу перенесіть їх', 409);
  }
  await pool.query('UPDATE own_categories SET parent_id = CASE WHEN $3 THEN $4 ELSE parent_id END, name = COALESCE($5, name), archived = COALESCE($6, archived) WHERE user_id = $1 AND id = $2',
    [userId, id, input.parentId !== undefined, input.parentId ?? null, input.name || null, input.archived ?? null]);
  return { status: 'saved' as const, result: { id } };
}

export async function categoryUsage(userId: string, id: string) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM own_tx WHERE user_id = $1 AND category_id = $2 AND deleted_at IS NULL', [userId, id]);
  return { count: rows[0].n as number };
}

export async function deleteCategory(userId: string, id: string, moveTo?: string) {
  const n = (await categoryUsage(userId, id)).count;
  if (n && !moveTo) throw new IntegrationError(`У статті є операції (${n}) — спершу оберіть, на яку статтю їх перенести`, 409);
  if (moveTo === id) throw new IntegrationError('Не можна перенести операції на ту саму статтю', 400);
  const kids = await pool.query('SELECT 1 FROM own_categories WHERE user_id = $1 AND parent_id = $2 AND NOT deleted LIMIT 1', [userId, id]);
  if (kids.rows.length) throw new IntegrationError('У папці є статті — спершу перенесіть їх', 409);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (n) await c.query('UPDATE own_tx SET category_id = $3 WHERE user_id = $1 AND category_id = $2', [userId, id, moveTo]);
    await c.query('UPDATE own_categories SET deleted = true WHERE user_id = $1 AND id = $2', [userId, id]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  return { status: 'deleted' as const, moved: n, result: null };
}

export async function projects(userId: string) {
  const { rows } = await pool.query('SELECT id, name FROM own_projects WHERE user_id = $1 ORDER BY name', [userId]);
  return rows;
}

export interface TxQuery { from?: string; to?: string; type?: 'income' | 'expense'; accountId?: string; categoryId?: string; projectId?: string; q?: string; max?: number; /** also the old BAS history rows that move no money (Drive copies) */ withHistory?: boolean; /** leave out the history taken from «Деньги ОК» (source dengi-ok) */ noOld?: boolean }

export async function transactions(userId: string, q: TxQuery) {
  const max = Math.min(q.max ?? 1500, 20000);
  const { rows } = await pool.query(`
    SELECT t.id, t.type, t.amount::text, t.currency, t.amount_base::text AS amount_base, t.account_id, t.category_id, c.name AS category_name, t.project_id,
      t.description, t.counterparty, to_char(t.op_date, 'YYYY-MM-DD') AS d, t.source
    FROM own_tx t JOIN own_accounts a ON a.user_id = t.user_id AND a.id = t.account_id AND NOT a.hidden
    LEFT JOIN own_categories c ON c.user_id = t.user_id AND c.id = t.category_id
    WHERE t.user_id = $1 AND t.deleted_at IS NULL AND ($10::boolean OR NOT t.no_cash) AND NOT ($11::boolean AND t.source = 'dengi-ok') AND ($2::date IS NULL OR t.op_date >= $2) AND ($3::date IS NULL OR t.op_date <= $3)
      AND ($4::text IS NULL OR t.type = $4) AND ($5::text IS NULL OR t.account_id = $5) AND ($6::text IS NULL OR t.category_id IN (WITH RECURSIVE k(id) AS (SELECT $6::text UNION SELECT c2.id FROM own_categories c2 JOIN k ON c2.parent_id = k.id WHERE c2.user_id = $1) SELECT id FROM k)) AND ($7::text IS NULL OR t.project_id = $7)
      AND ($8::text IS NULL OR t.description ILIKE '%' || $8 || '%' OR t.counterparty ILIKE '%' || $8 || '%' OR c.name ILIKE '%' || $8 || '%')
    ORDER BY t.op_date DESC, t.created_at DESC, t.id DESC LIMIT $9`,
  [userId, q.from ?? null, q.to ?? null, q.type ?? null, q.accountId ?? null, q.categoryId ?? null, q.projectId ?? null, q.q || null, max + 1, !!q.withHistory, !!q.noOld]);
  const complete = rows.length <= max;
  return {
    complete,
    items: rows.slice(0, max).map((t: any) => ({
      id: t.id, kind: t.type, type: t.type, amount: money(t.amount, t.currency), currency: t.currency,
      amountBase: t.currency === 'UAH' ? money(t.amount, 'UAH') : t.amount_base === null ? null : money(t.amount_base, 'UAH'), baseCurrency: 'UAH',
      accountId: t.account_id, categoryId: t.category_id || null, categoryName: t.category_name || null, projectId: t.project_id || null,
      comment: t.description === '—' ? '' : t.description ?? '', counterparty: t.counterparty ?? '', occurredAt: t.d + 'T00:00:00Z', localDate: t.d, source: t.source ?? '',
      time: timeFromText(t.description ?? ''),
    })),
  };
}

// ---------- writes (the tap in the app is the confirmation) ----------

export interface TxInput { type: 'income' | 'expense'; amount: string; accountId: string; categoryId: string; projectId?: string | null; date?: string; description: string; counterparty?: string }

async function accountOf(userId: string, id: string) {
  const { rows } = await pool.query('SELECT id, currency FROM own_accounts WHERE user_id = $1 AND id = $2', [userId, id]);
  if (!rows[0]) throw new IntegrationError('Немає такого рахунку', 400);
  return rows[0] as { id: string; currency: string };
}
async function checkCategory(userId: string, id: string) {
  const { rows } = await pool.query('SELECT 1 FROM own_categories WHERE user_id = $1 AND id = $2 AND NOT deleted', [userId, id]);
  if (!rows[0]) throw new IntegrationError('Немає такої статті', 400);
}

export async function addTransaction(userId: string, input: TxInput, _confirmationToken?: string) {
  const acc = await accountOf(userId, input.accountId);
  await checkCategory(userId, input.categoryId);
  const id = newId('tx');
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, account_id, category_id, project_id, description, counterparty, op_date, source)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'app')`,
  [userId, id, input.type, input.amount, acc.currency, input.accountId, input.categoryId, input.projectId || null, input.description || '', input.counterparty ?? '', (input.date ?? kyivToday()).slice(0, 10)]);
  return { status: 'saved' as const, id, result: { id } };
}

/** The same entry written a moment ago (a retry from the phone must not write a second copy). */
export async function findNewTransaction(userId: string, input: TxInput): Promise<string | null> {
  const { rows } = await pool.query(`SELECT id FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND op_date = $2 AND account_id = $3 AND category_id = $4 AND type = $5
    AND amount = $6::numeric AND description = $7 ORDER BY created_at DESC LIMIT 1`,
  [userId, (input.date ?? kyivToday()).slice(0, 10), input.accountId, input.categoryId, input.type, input.amount, input.description || '']);
  return rows[0]?.id ?? null;
}

export async function editTransaction(userId: string, id: string, input: { description?: string; date?: string; categoryId?: string; amount?: string }) {
  if (input.categoryId) await checkCategory(userId, input.categoryId);
  const r = await pool.query(`UPDATE own_tx SET description = COALESCE($3, description), op_date = COALESCE($4::date, op_date), category_id = COALESCE($5, category_id),
    amount = COALESCE($6::numeric, amount), amount_base = CASE WHEN $6::numeric IS NULL THEN amount_base ELSE NULL END WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL`,
  [userId, id, input.description ?? null, input.date?.slice(0, 10) ?? null, input.categoryId ?? null, input.amount ?? null]);
  if (!r.rowCount) throw new IntegrationError('Запис не знайдено', 404);
  return { status: 'saved' as const, result: { id } };
}

/** Deletes an operation or a transfer (soft: kept for the archive, out of balances). */
export async function deleteTransaction(userId: string, id: string) {
  const a = await pool.query('UPDATE own_tx SET deleted_at = now() WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL', [userId, id]);
  const b = a.rowCount ? { rowCount: 0 } : await pool.query('UPDATE own_transfers SET deleted_at = now() WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL', [userId, id]);
  if (!a.rowCount && !b.rowCount) throw new IntegrationError('Запис не знайдено', 404);
  return { status: 'deleted' as const, result: { id } };
}

/** Photo/scan kept in the app's own database; the link is «own:<id>» and is served by /talko/files/:fid/raw. */
export async function uploadFile(userId: string, input: { name: string; contentType: string; data: string }) {
  const bytes = Buffer.from(input.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''), 'base64');
  if (bytes.length > 12_000_000) throw new IntegrationError('Файл завеликий', 413);
  const name = input.name.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 120) || 'file';
  const { rows } = await pool.query('INSERT INTO own_files (user_id, name, content_type, data) VALUES ($1,$2,$3,$4) RETURNING id', [userId, name, input.contentType, bytes]);
  return { url: 'own:' + rows[0].id, fileId: String(rows[0].id) };
}
export async function fileBytes(userId: string, url: string) {
  const { rows } = await pool.query('SELECT content_type, data FROM own_files WHERE user_id = $1 AND id = $2', [userId, Number(url.replace(/^own:/, '')) || 0]);
  return rows[0] ? { contentType: rows[0].content_type as string, data: rows[0].data as Buffer } : null;
}

export async function transfer(userId: string, input: { fromAccountId: string; toAccountId: string; amount: string; amountTo?: string; description?: string; date?: string }, confirmationToken?: string) {
  const [from, to] = await Promise.all([accountOf(userId, input.fromAccountId), accountOf(userId, input.toAccountId)]);
  if (from.id === to.id) throw new IntegrationError('Рахунки мають бути різні', 400);
  if (from.currency !== to.currency && !input.amountTo) throw new IntegrationError('Для обміну потрібна сума зарахування (курс)', 400);
  if (!confirmationToken) return { status: 'needs_confirmation' as const, confirmationToken: 'dry-run-ok', preview: { ...input } };
  const id = newId('tr');
  await pool.query('INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, amount_to, description, op_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [userId, id, from.id, to.id, input.amount, from.currency !== to.currency ? input.amountTo : null, input.description ?? '', (input.date ?? kyivToday()).slice(0, 10)]);
  return { status: 'saved' as const, result: { id } };
}

export async function findTransfer(userId: string, input: { fromAccountId: string; toAccountId: string; amount: string; date?: string }): Promise<Json | null> {
  const { rows } = await pool.query(`SELECT id FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL AND from_account_id = $2 AND to_account_id = $3 AND amount = $4::numeric
    AND op_date BETWEEN $5::date AND $6::date ORDER BY created_at DESC LIMIT 1`, [userId, input.fromAccountId, input.toAccountId, input.amount, (input.date ?? kyivToday()).slice(0, 10), kyivToday()]);
  // (a transfer TALKO took only as of a later day counts too: any day from its own to today)
  return rows[0] ? { id: rows[0].id } : null;
}

export async function editTransfer(userId: string, id: string, input: { date?: string; amount?: string; amountTo?: string; description?: string; fromAccountId?: string; toAccountId?: string }) {
  // 21.12 Юрій: the accounts of a transfer can be changed too (a bank transfer recorded on the wrong account)
  if (input.fromAccountId || input.toAccountId) {
    const cur = (await pool.query('SELECT from_account_id, to_account_id, amount_to FROM own_transfers WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL', [userId, id])).rows[0];
    if (!cur) throw new IntegrationError('Переказ не знайдено', 404);
    const [from, to] = await Promise.all([accountOf(userId, input.fromAccountId ?? cur.from_account_id), accountOf(userId, input.toAccountId ?? cur.to_account_id)]);
    if (from.id === to.id) throw new IntegrationError('Рахунки мають бути різні', 400);
    const fx = from.currency !== to.currency;
    if (fx && !(input.amountTo ?? cur.amount_to)) throw new IntegrationError('Для обміну потрібна сума зарахування (курс)', 400);
    await pool.query('UPDATE own_transfers SET from_account_id = $3, to_account_id = $4, amount_to = $5 WHERE user_id = $1 AND id = $2',
      [userId, id, from.id, to.id, fx ? (input.amountTo ?? cur.amount_to) : null]);
  }
  const r = await pool.query(`UPDATE own_transfers SET op_date = COALESCE($3::date, op_date), amount = COALESCE($4::numeric, amount), amount_to = CASE WHEN amount_to IS NULL THEN NULL ELSE COALESCE($5::numeric, amount_to) END,
    description = COALESCE($6, description) WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL`,
  [userId, id, input.date?.slice(0, 10) ?? null, input.amount ?? null, input.amountTo ?? null, input.description ?? null]);
  if (!r.rowCount) throw new IntegrationError('Переказ не знайдено', 404);
  return { ok: true, id };
}

export async function listTransfers(userId: string, q: { from?: string; to?: string; noOld?: boolean } = {}): Promise<Json[]> {
  const { rows } = await pool.query(`SELECT r.id, r.from_account_id, r.to_account_id, r.amount::text, r.amount_to::text, r.description, to_char(r.op_date, 'YYYY-MM-DD') AS d,
      fa.currency AS cur, ta.currency AS cur_to
    FROM own_transfers r JOIN own_accounts fa ON fa.user_id = r.user_id AND fa.id = r.from_account_id JOIN own_accounts ta ON ta.user_id = r.user_id AND ta.id = r.to_account_id
    WHERE r.user_id = $1 AND r.deleted_at IS NULL AND ($2::date IS NULL OR r.op_date >= $2) AND ($3::date IS NULL OR r.op_date <= $3)
      AND NOT ($4::boolean AND r.id LIKE 'dt\\_%') ORDER BY r.op_date DESC, r.created_at DESC`, [userId, q.from ?? null, q.to ?? null, !!q.noOld]);
  // noon Kyiv time: the day stays the same whatever time zone reads it
  return rows.map((r: any) => ({ id: r.id, fromAccountId: r.from_account_id, toAccountId: r.to_account_id, amount: Number(r.amount), amountTo: r.amount_to === null ? Number(r.amount) : Number(r.amount_to),
    currency: r.cur, currencyTo: r.cur_to, description: r.description, date: r.d + 'T10:00:00Z' }));
}

/**
 * 02.01.2027 Юрій «щоб можна було зайти, подивитися витрати за роки, місяці по статтям або по рахункам … в діаграмі»:
 * sums of one kind (expenses or income) per day / month / year, and per category, for any period since 2015, chosen
 * accounts and chosen categories (a folder counts with everything inside it). Whole hryvnias per operation (rounded:
 * <50 kopecks down, ≥50 up — Юрій 19.12), like every other total in the app; other currencies by their hryvnia value.
 */
export async function stats(userId: string, q: { from: string; to: string; type: 'income' | 'expense'; unit: 'day' | 'month' | 'year'; accounts?: string[]; cats?: string[]; cur?: 'UAH' | 'USD' | 'EUR'; ranges?: [string, string][] }) {
  const fmtKey = q.unit === 'day' ? 'YYYY-MM-DD' : q.unit === 'month' ? 'YYYY-MM' : 'YYYY';
  const cur = q.cur ?? 'UAH';
  const y1 = Number(q.from.slice(0, 4)), y2 = Number(q.to.slice(0, 4));
  const yr = await yearRates(userId, y1, y2, [cur]);
  const flat: Record<string, Record<string, number>> = {};
  for (const [y, m] of Object.entries(yr)) { flat[y] = { UAH: 1 }; for (const [cc, r] of Object.entries(m)) flat[y][cc] = r.rate; }
  const params = [userId, q.from, q.to, q.type, q.accounts?.length ? q.accounts : null, q.cats?.length ? q.cats : null, JSON.stringify(flat), cur, q.ranges?.length ? q.ranges.map((r) => r[0]) : null, q.ranges?.length ? q.ranges.map((r) => r[1]) : null];
  // each operation: its own currency → hryvnias at its year's average rate → the chosen currency; whole units per operation
  const base = `WITH RECURSIVE k(id) AS (SELECT unnest($6::text[]) UNION SELECT c2.id FROM own_categories c2 JOIN k ON c2.parent_id = k.id WHERE c2.user_id = $1),
    raw AS (SELECT t.op_date, t.category_id,
        CASE WHEN t.currency = $8 THEN t.amount
          ELSE t.amount * ($7::jsonb -> extract(year FROM t.op_date)::int::text ->> t.currency)::numeric
               / ($7::jsonb -> extract(year FROM t.op_date)::int::text ->> $8)::numeric END AS v0,
        CASE WHEN $8 = 'UAH' AND t.currency <> 'UAH' THEN t.amount_base END AS fb
      FROM own_tx t JOIN own_accounts a ON a.user_id = t.user_id AND a.id = t.account_id AND NOT a.hidden
      WHERE t.user_id = $1 AND t.deleted_at IS NULL AND NOT t.no_cash AND t.type = $4 AND t.op_date BETWEEN $2::date AND $3::date
        AND ($5::text[] IS NULL OR t.account_id = ANY($5)) AND ($6::text[] IS NULL OR t.category_id IN (SELECT id FROM k))
        AND ($9::date[] IS NULL OR EXISTS (SELECT 1 FROM unnest($9::date[], $10::date[]) AS r(a, b) WHERE t.op_date BETWEEN r.a AND r.b))),
    rows AS (SELECT op_date, category_id, round(coalesce(v0, fb)) AS v FROM raw)`;
  const [b, c, m] = await Promise.all([
    pool.query(`${base} SELECT to_char(op_date, '${fmtKey}') AS key, sum(v)::text AS total, count(*)::int AS n FROM rows WHERE v IS NOT NULL GROUP BY 1 ORDER BY 1`, params),
    pool.query(`${base} SELECT r.category_id AS id, coalesce(c.name, '—') AS name, sum(r.v)::text AS total, count(*)::int AS n FROM rows r
      LEFT JOIN own_categories c ON c.user_id = $1 AND c.id = r.category_id WHERE r.v IS NOT NULL GROUP BY 1, 2 ORDER BY sum(r.v) DESC`, params),
    pool.query(`${base} SELECT count(*)::int AS n FROM rows WHERE v IS NULL`, params),
  ]);
  const total = b.rows.reduce((s: number, r: any) => s + Number(r.total), 0);
  const used = Object.entries(yr).map(([year, mm]) => ({ year: Number(year), ...Object.fromEntries(Object.entries(mm).map(([cc, r]) => [cc, { rate: Math.round(r.rate * 100) / 100, source: r.source }])) }));
  return {
    from: q.from, to: q.to, unit: q.unit, type: q.type, baseCurrency: cur, currency: cur, yearRates: used, skipped: m.rows[0].n,
    total: total.toFixed(2), count: b.rows.reduce((s: number, r: any) => s + r.n, 0),
    buckets: b.rows.map((r: any) => ({ key: r.key, total: Number(r.total).toFixed(2), count: r.n })),
    byCategory: c.rows.map((r: any) => ({ id: r.id ?? '—', name: r.name, total: Number(r.total).toFixed(2), count: r.n, percent: total ? Math.round(Number(r.total) * 10000 / total) / 100 : 0 })),
  };
}
