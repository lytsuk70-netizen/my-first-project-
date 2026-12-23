/**
 * TALKO business accounts fed from the app (14.12, Юрій): «Гроші ОК» keeps its own books; TALKO gets separate accounts
 * «Банк ФОП Луцюк Ю.П.», «Банк ПВ-3», «Банк ПВ-5», «Банк ПВ-6», «Банк ПВ», «Банк Баня», each with its own balance and project.
 *  - an operation of the matching category goes to that account with the project;
 *  - an expense paid from personal money also gets an income «Внесок власника» on that account (the balance never goes below what was put in);
 *  - everything on the app's «ФОП» account goes to «Банк ФОП Луцюк Ю.П.»; transfers into it = «Внесок власника», out of it = «Виплати власнику».
 * Nothing is written before the user saw the list and pressed «Так» in the app (dry run → plan). After that new/changed/deleted entries follow
 * in the background. Every TALKO document is remembered (talko_mirror), so nothing is written twice.
 */
import { pool } from '../db.js';
import { roundAllowed } from '../dbUsage.js';
import { talko } from './talko.js';
import * as OWN from './own.js';

type Json = Record<string, any>;

const FOP_ACC = 'finance_1794994003011_tQ2bFQOaNMnBGttCBfYt';
export const TARGETS = [
  { key: 'fop', name: 'Банк ФОП Луцюк Ю.П.', account: FOP_ACC, project: 'Ei1PIkrjLmMWBqFPCzne', cats: ['Pa04XqdTH1r0uzF206a6'] },
  { key: 'pv3', name: 'Банк ПВ-3', account: 'finance_1797264261543_okB8fjTJ2YJVmBDw1nvb', project: 'gS3t3gabbj5oeTe0KgQe', cats: ['qorwyBRx8XMzyAAUo3LR'] },
  { key: 'pv5', name: 'Банк ПВ-5', account: 'finance_1797264263138_TRGfPyN3wXjL8EF7dvHB', project: 'N02sTQRPWW2pNeIg7Sky', cats: ['eTP0iPCi6zyg2C6wZEpG'] },
  { key: 'pv', name: 'Банк ПВ', account: 'finance_1797264310673_ENR9u8slMx3eYe3CMdti', project: '0mXYaIK1BL6ktYEid8Ab', cats: ['yFRTHhBojEZ4hsc87A00'] },
  { key: 'banya', name: 'Банк Баня', account: 'finance_1797264404932_Sou3Fohhc3yqSBuqNmiT', project: '4cSCZKX8CNJn3N0lbvTu', cats: ['fbmtr6RLKLo82AupK6lW'] },
  { key: 'pv6', name: 'Банк ПВ-6', account: 'finance_1797264438648_gcpQAaHWO03xQNseSpLf', project: '0Pxb5sfKehvsuSLMHwxA', cats: ['jUqerFOHwWood0AeAMah'] },
];
/** Category names that mean the same target (a category made in the app has its own id). */
const NAMES: Record<string, string> = { 'витрати фоп луцюк ю.п.': 'fop', 'пв-3': 'pv3', 'витрати пв-3': 'pv3', 'витрати пв-5': 'pv5', 'пв-5': 'pv5', 'пв': 'pv', 'баня': 'banya', 'пв-6': 'pv6', 'витрати пв-6': 'pv6' };
const CAT_CONTRIB = 'gC8k4eUSxgzmWCnudj2j'; // income «Внесок власника»
const CAT_PAYOUT = 'exp_div_owner';         // expense «Виплати власнику»
/** App categories that still exist in TALKO (Юрій 19.12 removed the rest). */
const TALKO_KEEP = new Set<string>([...TARGETS.flatMap((t) => t.cats), CAT_CONTRIB]);
// «Комерція 4» was removed from TALKO (Юрій 19.12): its income goes to TALKO's «Основна виручка»
const TALKO_MAP: Record<string, string> = { dfhrmKGQ02BvSMfIL3IN: 'inc_revenue' };
const REASON = 'Юрій, 14.12: рахунки ФОП/ПВ у TALKO з «Гроші ОК»';
/** Ids TALKO itself made (the app's own ones carry a prefix like tx_/cat_/tr_). */
const talkoLike = (id: string | null | undefined) => !!id && /^[A-Za-z0-9]{18,22}$/.test(id);

export interface Doc { key: string; account: string; type: 'income' | 'expense'; amount: string; date: string; categoryId: string; projectId: string; description: string; ownId: string; target: string; note?: string }

const fpOf = (d: Doc) => [d.account, d.type, d.amount, d.date, d.categoryId, d.description].join('|');
const round2 = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

/** What TALKO should hold, computed from the app's books. */
export async function desired(userId: string): Promise<{ docs: Doc[]; skipped: Json[] }> {
  const cats = await pool.query("SELECT id, name, parent_id, type FROM own_categories WHERE user_id = $1", [userId]);
  const targetOfCat = new Map<string, (typeof TARGETS)[number]>();
  for (const t of TARGETS) for (const c of t.cats) targetOfCat.set(c, t);
  for (const c of cats.rows) { const k = c.type === 'expense' ? NAMES[String(c.name).trim().toLowerCase()] : undefined; const t = TARGETS.find((x) => x.key === k); if (t && !targetOfCat.has(c.id)) targetOfCat.set(c.id, t); }
  for (let pass = 0; pass < 3; pass++) for (const c of cats.rows) if (c.parent_id && targetOfCat.has(c.parent_id) && !targetOfCat.has(c.id)) targetOfCat.set(c.id, targetOfCat.get(c.parent_id)!);
  const accs = await pool.query('SELECT id, name FROM own_accounts WHERE user_id = $1', [userId]);
  const accName = new Map<string, string>(accs.rows.map((a: any) => [a.id, a.name]));
  const fop = TARGETS[0];
  const docs: Doc[] = [];
  const skipped: Json[] = [];
  const { rows } = await pool.query(`SELECT id, type, amount::text, currency, amount_base::text AS amount_base, account_id, category_id, description, to_char(op_date, 'YYYY-MM-DD') AS d
    FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND NOT no_cash AND source <> 'dengi-ok' AND (account_id = $2 OR category_id = ANY($3::text[])) ORDER BY op_date, created_at`,
  [userId, FOP_ACC, [...targetOfCat.keys()]]);
  for (const t of rows) {
    const target = t.account_id === FOP_ACC ? fop : targetOfCat.get(t.category_id);
    if (!target) continue;
    const uah = t.currency === 'UAH' ? Number(t.amount) : t.amount_base !== null ? Number(t.amount_base) : null;
    if (uah === null) { skipped.push({ id: t.id, date: t.d, amount: t.amount, currency: t.currency, description: t.description, why: 'немає суми в гривнях' }); continue; }
    const desc = (t.description || '').trim() || '—';
    // 19.12 Юрій: the app's personal categories are gone from TALKO — only these stay there (targets, «Внесок власника», TALKO's own exp_/inc_)
    const category = TALKO_MAP[t.category_id] ?? (TALKO_KEEP.has(t.category_id) || /^(exp|inc)_/.test(t.category_id ?? '') ? t.category_id : t.type === 'income' ? 'inc_other' : target.cats[0]);
    docs.push({ key: `${t.id}:main`, ownId: t.id, target: target.name, account: target.account, type: t.type, amount: round2(uah), date: t.d, categoryId: category, projectId: target.project, description: desc });
    if (t.type === 'expense' && t.account_id !== target.account) {
      const from = accName.get(t.account_id) ?? 'особистих';
      docs.push({ key: `${t.id}:contrib`, ownId: t.id, target: target.name, account: target.account, type: 'income', amount: round2(uah), date: t.d, categoryId: CAT_CONTRIB, projectId: target.project,
        description: `Внесок власника з «${from}»: ${desc}`, note: 'внесок' });
    }
  }
  // transfers into/out of the ФОП account made in the app after the switch (older ones are TALKO transfers already)
  const tr = await pool.query(`SELECT id, from_account_id, to_account_id, amount::text, amount_to::text, description, to_char(op_date, 'YYYY-MM-DD') AS d
    FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL AND id NOT LIKE 'dt\\_%' AND (from_account_id = $2 OR to_account_id = $2) ORDER BY op_date`, [userId, FOP_ACC]);
  for (const r of tr.rows) {
    if (talkoLike(r.id)) continue;
    const into = r.to_account_id === FOP_ACC;
    const other = accName.get(into ? r.from_account_id : r.to_account_id) ?? '';
    const amount = round2(Number(into ? (r.amount_to ?? r.amount) : r.amount));
    docs.push({ key: `${r.id}:tr`, ownId: r.id, target: fop.name, account: FOP_ACC, type: into ? 'income' : 'expense', amount, date: r.d, categoryId: into ? CAT_CONTRIB : CAT_PAYOUT, projectId: fop.project,
      description: (into ? `Внесок власника з «${other}»` : `Виплата власнику на «${other}»`) + (r.description ? `: ${r.description}` : ''), note: 'переказ' });
  }
  return { docs, skipped };
}

// ---------- TALKO calls (preview → confirm) ----------
const tokenOf = (r: Json) => r.confirmationToken ?? r.previewToken ?? (typeof r.message === 'string' ? r.message.match(/confirmationToken:\s*([A-Za-z0-9_\-]+)/)?.[1] : undefined) ?? null;
async function confirmed(userId: string, tool: string, args: Json): Promise<Json> {
  let r = await talko(userId, tool, args);
  const token = tokenOf(r);
  if (token) r = await talko(userId, tool, { ...args, confirmationToken: token, confirmationReason: REASON });
  if (tokenOf(r) && !r.id && !r.transactionId) throw new Error(`${tool}: TALKO не підтвердив`);
  return r;
}
function idIn(r: Json): string | null {
  const v = r.id ?? r.transactionId ?? r.transaction?.id ?? r.result?.id;
  if (typeof v === 'string' && v.length >= 15) return v;
  const m = JSON.stringify(r).match(/"(?:id|transactionId)":"([A-Za-z0-9_-]{15,40})"/);
  return m ? m[1] : null;
}
/** TALKO rows (all accounts) since a day, by id. */
async function talkoRows(userId: string, from: string): Promise<Map<string, Json>> {
  const m = new Map<string, Json>();
  let cursor: string | undefined;
  for (let p = 0; p < 40; p++) {
    const r = await talko(userId, 'talko_list_finance_transactions', { dateFrom: from, limit: 100, cursor });
    for (const t of r.transactions ?? []) m.set(String(t.id), t);
    if (!r.hasMore || !r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return m;
}
const sameDoc = (t: Json, d: Doc) => String(t.accountId) === d.account && t.type === d.type && Math.abs(Number(t.amount) - Number(d.amount)) < 0.005
  && String(t.date).slice(0, 10) === d.date && String(t.description ?? '') === d.description;

async function create(userId: string, d: Doc, existing: Map<string, Json>, taken: Set<string>): Promise<string> {
  // the same document written before (a lost answer) is taken, never a second copy
  for (const [id, t] of existing) if (!taken.has(id) && sameDoc(t, d)) return id;
  const r = await confirmed(userId, 'talko_add_transaction', { type: d.type, amount: Number(d.amount), accountId: d.account, categoryId: d.categoryId, projectId: d.projectId, description: d.description, date: d.date });
  const id = idIn(r);
  if (!id) throw new Error('TALKO не назвав id нового запису');
  return id;
}
async function remove(userId: string, id: string) {
  try { await confirmed(userId, 'talko_delete_transaction', { transactionId: id }); }
  catch (e: any) { if (!/не знайдено|NOT_FOUND/i.test(String(e?.message))) throw e; }
}

// ---------- state, plan, run ----------
export async function state(userId: string) {
  const { rows } = await pool.query('SELECT enabled, plan, planned_at, last_run, last_error, report FROM talko_mirror_state WHERE user_id = $1', [userId]);
  return rows[0] ?? { enabled: false, plan: null, planned_at: null, last_run: null, last_error: null, report: null };
}

/** The list the user sees before saying «Так»: what will be written, per account. Nothing changes in TALKO. */
export async function plan(userId: string) {
  if (!(await OWN.isOwn(userId))) throw new Error('Спершу застосунок має працювати на власній базі');
  const { docs, skipped } = await desired(userId);
  const have = await pool.query('SELECT key FROM talko_mirror WHERE user_id = $1', [userId]);
  const done = new Set(have.rows.map((r: any) => r.key));
  const byTarget = TARGETS.map((t) => {
    const list = docs.filter((d) => d.account === t.account);
    const sum = (type: string) => round2(list.filter((d) => d.type === type).reduce((s, d) => s + Number(d.amount), 0));
    return { key: t.key, name: t.name, income: sum('income'), expense: sum('expense'), count: list.length,
      rows: list.map((d) => ({ key: d.key, date: d.date, type: d.type, amount: d.amount, description: d.description, note: d.note ?? null, done: done.has(d.key) })) };
  });
  const p = { at: new Date().toISOString(), targets: byTarget, skipped };
  await pool.query(`INSERT INTO talko_mirror_state (user_id, plan, planned_at) VALUES ($1,$2,now())
    ON CONFLICT (user_id) DO UPDATE SET plan = EXCLUDED.plan, planned_at = now()`, [userId, p]);
  return p;
}

export async function enable(userId: string) {
  await pool.query(`INSERT INTO talko_mirror_state (user_id, enabled) VALUES ($1, true) ON CONFLICT (user_id) DO UPDATE SET enabled = true`, [userId]);
  kick(userId);
  return { ok: true };
}

const busy = new Set<string>();
/** Brings TALKO in line with the app (only after the user enabled it). */
export async function sync(userId: string) {
  if (busy.has(userId)) return;
  busy.add(userId);
  const report = { created: 0, edited: 0, deleted: 0, replaced: 0, errors: [] as string[] };
  try {
    const st = await state(userId);
    if (!st.enabled || !(await OWN.isOwn(userId))) return;
    const { docs } = await desired(userId);
    const want = new Map(docs.map((d) => [d.key, d]));
    const { rows: mine } = await pool.query('SELECT key, talko_id, account_id, fp FROM talko_mirror WHERE user_id = $1', [userId]);
    const have = new Map<string, any>(mine.map((r: any) => [r.key, r]));
    const oldest = docs.reduce((m, d) => (d.date < m ? d.date : m), new Date().toISOString().slice(0, 10));
    const existing = await talkoRows(userId, oldest < '2026-11-01' ? oldest : '2026-11-01');
    const taken = new Set<string>(mine.map((r: any) => r.talko_id));
    const save = (key: string, id: string, d: Doc) => pool.query(`INSERT INTO talko_mirror (user_id, key, talko_id, account_id, fp) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id, key) DO UPDATE SET talko_id = EXCLUDED.talko_id, account_id = EXCLUDED.account_id, fp = EXCLUDED.fp, updated_at = now()`, [userId, key, id, d.account, fpOf(d)]);
    for (const d of docs) {
      try {
        const h = have.get(d.key);
        if (h && h.fp === fpOf(d)) continue;
        if (h && h.account_id === d.account) {
          // same account: change it in place (amount, date, comment, category)
          await confirmed(userId, 'talko_edit_transaction', { transactionId: h.talko_id, amount: Number(d.amount), date: d.date, description: d.description, categoryId: d.categoryId });
          await save(d.key, h.talko_id, d); report.edited++; continue;
        }
        if (h) { await remove(userId, h.talko_id); report.deleted++; }
        // an entry that came from TALKO keeps its document when it already sits on the right account
        const same = d.key.endsWith(':main') && talkoLike(d.ownId) ? existing.get(d.ownId) : undefined;
        if (same && String(same.accountId) === d.account) {
          taken.add(d.ownId);
          if (!sameDoc(same, d)) await confirmed(userId, 'talko_edit_transaction', { transactionId: d.ownId, amount: Number(d.amount), date: d.date, description: d.description, categoryId: d.categoryId });
          await save(d.key, d.ownId, d); continue;
        }
        const id = await create(userId, d, existing, taken);
        taken.add(id);
        await save(d.key, id, d); report.created++;
        // the old copy on a personal account goes (Юрій, 14.12: personal data leaves TALKO)
        if (same) { await remove(userId, d.ownId); report.replaced++; }
      } catch (e: any) { report.errors.push(`${d.date} ${d.amount} ${d.description.slice(0, 40)}: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    // entries deleted in the app (or moved to another category) leave TALKO too
    for (const [key, h] of have) {
      if (want.has(key)) continue;
      try { await remove(userId, h.talko_id); await pool.query('DELETE FROM talko_mirror WHERE user_id = $1 AND key = $2', [userId, key]); report.deleted++; }
      catch (e: any) { report.errors.push(`видалення ${h.talko_id}: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    await pool.query('UPDATE talko_mirror_state SET last_run = now(), last_error = $2, report = $3 WHERE user_id = $1',
      [userId, report.errors.length ? report.errors.slice(0, 3).join('; ') : null, report]);
  } catch (e: any) {
    await pool.query('UPDATE talko_mirror_state SET last_run = now(), last_error = $2 WHERE user_id = $1', [userId, String(e?.message ?? e).slice(0, 300)]).catch(() => {});
  } finally { busy.delete(userId); }
  return report;
}

export function kick(userId: string) { setTimeout(() => { sync(userId).catch((e) => console.error('talko mirror', e?.message ?? e)); }, 2_000); }

export function startTalkoMirror() {
  const tick = async () => {
    if (!roundAllowed('talko-mirror')) return;
    const { rows } = await pool.query('SELECT user_id FROM talko_mirror_state WHERE enabled').catch(() => ({ rows: [] as any[] }));
    for (const r of rows) await sync(r.user_id).catch((e) => console.error('talko mirror', e?.message ?? e));
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 60 * 60_000); // changes in the app kick it at once; this round is only a safety net
}
