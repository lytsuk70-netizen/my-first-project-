/**
 * Moving the books from TALKO into the app (Юрій, 13.12). Everything of the personal contour is copied with its TALKO ids:
 * accounts with opening balances, categories, projects, operations, transfers and the attached files. Then every account's
 * balance computed by the app is compared with TALKO's; the app is switched over only when they all match to the kopeck.
 */
import { pool } from '../db.js';
import { IntegrationError } from './http.js';
import * as OWN from './own.js';
import { talko } from './talko.js';

type Json = Record<string, any>;
const kyiv = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
const TYPE_MAP: Record<string, string> = { cash: 'cash', bank: 'bank', card: 'card', deposit: 'savings', savings: 'savings', credit: 'debt', loan: 'debt' };
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

function entities(): Set<string> {
  const raw = process.env.TALKO_ENTITY_IDS ?? 'hm3HL8FgqM1RHcr9hH8L,rdXfhqXyKQ9bmzOG1hC2';
  return new Set(raw.split(',').map((x) => x.trim()).filter(Boolean));
}

export interface ImportReport {
  at: string; accounts: number; categories: number; operations: number; transfers: number; files: number; filesFailed: number;
  rows: Array<{ id: string; name: string; currency: string; talko: string; app: string; ok: boolean }>; allOk: boolean; warnings: string[];
}

/** Reads everything from TALKO (nothing is written there). */
async function readTalko(userId: string) {
  const acc = await talko(userId, 'talko_list_finance_accounts', {});
  const ent = entities();
  const all = (acc.accounts ?? []) as Json[];
  const accounts = ent.has('all') ? all : all.filter((a) => ent.has(String(a.entityId ?? a.legalEntityId ?? '')));
  const ids = new Set(accounts.map((a) => String(a.id)));
  const cats = ((await talko(userId, 'talko_list_finance_categories', {})).categories ?? []) as Json[];
  const pr = await talko(userId, 'talko_list_projects', { mode: 'registry', rawList: true, limit: 500 }).catch(() => ({} as Json));
  const projects = ((pr.projects ?? pr.items ?? []) as Json[]).map((p) => ({ id: String(p.id), name: String(p.name ?? p.title ?? '') }));
  const ops: Json[] = []; const seenOps = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 200; page++) {
    const r = await talko(userId, 'talko_list_finance_transactions', { limit: 200, ...(cursor ? { cursor } : {}) });
    for (const t of r.transactions ?? []) if (ids.has(String(t.accountId)) && !seenOps.has(String(t.id))) { seenOps.add(String(t.id)); ops.push(t); }
    if (!r.hasMore || !r.nextCursor) break;
    cursor = String(r.nextCursor);
  }
  const trs = new Map<string, Json>();
  for (const a of accounts) {
    let c: string | undefined;
    for (let page = 0; page < 100; page++) {
      const w = await talko(userId, 'talko_get_cash_workspace', { view: 'transfers', accountId: String(a.id), limit: 200, ...(c ? { cursor: c } : {}) });
      for (const t of w.transfers ?? []) if (t?.id) trs.set(String(t.id), t);
      if (!w.hasMore || !w.nextCursor) break;
      c = String(w.nextCursor);
    }
  }
  return { accounts, cats, projects, ops, transfers: [...trs.values()], ids };
}

export async function importFromTalko(userId: string): Promise<ImportReport> {
  const d = await readTalko(userId);
  const warnings: string[] = [];
  const transfers = d.transfers.filter((t) => {
    const inF = d.ids.has(String(t.fromAccountId)); const inT = d.ids.has(String(t.toAccountId));
    if (inF && inT) return true;
    if (inF || inT) warnings.push(`Переказ ${t.amount} ${t.currency} ${kyiv(t.date)} іде на рахунок поза особистими: не перенесено`);
    return false;
  });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (const t of ['own_tx', 'own_transfers', 'own_categories', 'own_accounts', 'own_projects']) await c.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]);
    let sort = 0;
    for (const a of d.accounts) {
      await c.query('INSERT INTO own_accounts (user_id, id, name, type, currency, opening_balance, hidden, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [userId, String(a.id), String(a.name), TYPE_MAP[a.type] ?? 'other', a.currency ?? 'UAH', String(a.openingBalance ?? 0), !!a.hidden, sort++]);
    }
    for (const x of d.cats) {
      await c.query('INSERT INTO own_categories (user_id, id, name, type, parent_id) VALUES ($1,$2,$3,$4,$5)', [userId, String(x.id), String(x.name), String(x.type), x.parentId ? String(x.parentId) : null]);
    }
    for (const p of d.projects) await c.query('INSERT INTO own_projects (user_id, id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, p.id, p.name]);
    for (const t of d.ops) {
      await c.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, amount_base, account_id, category_id, project_id, description, counterparty, op_date, source, no_cash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [userId, String(t.id), t.type, String(t.amount), t.currency ?? 'UAH', t.amountBase === null || t.amountBase === undefined ? null : String(t.amountBase), String(t.accountId),
        t.categoryId || null, t.projectId || null, String(t.description ?? ''), String(t.counterparty ?? ''), String(t.date).slice(0, 10), 'talko', !!t.noCash]);
    }
    for (const t of transfers) {
      const fx = t.currencyTo && t.currencyTo !== t.currency;
      await c.query('INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, amount_to, description, op_date, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [userId, String(t.id), String(t.fromAccountId), String(t.toAccountId), String(t.amount), fx ? String(t.amountTo) : null, String(t.description ?? ''), kyiv(t.date), t.createdAt ?? t.date]);
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }

  // files attached to entries: copied from TALKO's storage into the app's database
  let files = 0; let filesFailed = 0;
  const { rows: fl } = await pool.query("SELECT id, name, url, content_type FROM talko_tx_files WHERE user_id = $1 AND url NOT LIKE 'own:%'", [userId]);
  for (const f of fl) {
    try {
      const r = await fetch(String(f.url));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      const { rows } = await pool.query('INSERT INTO own_files (user_id, name, content_type, data) VALUES ($1,$2,$3,$4) RETURNING id', [userId, f.name, f.content_type || r.headers.get('content-type') || 'application/octet-stream', buf]);
      await pool.query('UPDATE talko_tx_files SET url = $3 WHERE user_id = $1 AND id = $2', [userId, f.id, 'own:' + rows[0].id]);
      files++;
    } catch (e: any) { filesFailed++; warnings.push(`Файл «${f.name}» не вдалося скопіювати: ${e?.message ?? e}`); }
  }

  // every account: the app's own balance must equal TALKO's to the kopeck
  const bal = await pool.query(`
    SELECT a.id, (a.opening_balance
      + COALESCE((SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) FROM own_tx t WHERE t.user_id = a.user_id AND t.account_id = a.id AND t.deleted_at IS NULL AND NOT t.no_cash), 0)
      + COALESCE((SELECT sum(COALESCE(r.amount_to, r.amount)) FROM own_transfers r WHERE r.user_id = a.user_id AND r.to_account_id = a.id AND r.deleted_at IS NULL), 0)
      - COALESCE((SELECT sum(r.amount) FROM own_transfers r WHERE r.user_id = a.user_id AND r.from_account_id = a.id AND r.deleted_at IS NULL), 0))::text AS balance
    FROM own_accounts a WHERE a.user_id = $1`, [userId]);
  const mine = new Map(bal.rows.map((r: any) => [r.id, r.balance]));
  const rows = d.accounts.map((a) => {
    const app = Number(mine.get(String(a.id)) ?? 0);
    return { id: String(a.id), name: String(a.name), currency: a.currency ?? 'UAH', talko: Number(a.balance ?? 0).toFixed(2), app: app.toFixed(2), ok: cents(app) === cents(a.balance) };
  });
  const report: ImportReport = {
    at: new Date().toISOString(), accounts: d.accounts.length, categories: d.cats.length, operations: d.ops.length, transfers: transfers.length, files, filesFailed,
    rows, allOk: rows.every((r) => r.ok) && filesFailed === 0, warnings,
  };
  await pool.query('INSERT INTO own_mode (user_id, enabled, imported_at, report) VALUES ($1,false,now(),$2) ON CONFLICT (user_id) DO UPDATE SET imported_at = now(), report = EXCLUDED.report',
    [userId, JSON.stringify(report)]);
  return report;
}

/** Fresh copy from TALKO, then the switch — only when every balance matches. */
export async function switchToOwn(userId: string) {
  if (await OWN.isOwn(userId)) throw new IntegrationError('Застосунок уже працює на власній базі', 409);
  const report = await importFromTalko(userId);
  if (!report.allOk) return { switched: false, report };
  await OWN.setOwn(userId, true);
  return { switched: true, report };
}

export async function ownStatus(userId: string) {
  const { rows } = await pool.query('SELECT enabled, imported_at, report FROM own_mode WHERE user_id = $1', [userId]);
  return { enabled: !!rows[0]?.enabled, importedAt: rows[0]?.imported_at ?? null, report: rows[0]?.report ?? null };
}
