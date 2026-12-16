/**
 * Entries Claude puts into the app for Юрій (14.12: «Добав сам»). Claude's threads cannot reach the app server, but both
 * reach TALKO, so a private TALKO journal note is the mailbox: Claude writes a note with topic «gok-inbox» and the text
 *   GOK-INBOX {"items":[{"type":"expense","amount":"727","account":"Моно","category":"Zeekr","description":"Зарядка (19:07)","date":"2026-12-14"}]}
 * Every minute the server takes such notes, writes the entries into the app's own books (at once on the phone), answers with
 * a «gok-result» note (what was saved, what was refused and why) and deletes the inbox note. The note id makes it idempotent;
 * an entry that looks already entered (same account, amount, day and type) is refused unless "force": true.
 * Transfers: {"type":"transfer","from":"Моно","to":"Кредо","amount":"18932","date":"YYYY-MM-DD"} (same-day duplicate refused).
 */
import { pool } from '../db.js';
import { talko } from './talko.js';
import * as OWN from './own.js';
import * as BTG from './bankTelegram.js';

type Json = Record<string, any>;
const tokenOf = (r: Json) => r.confirmationToken ?? r.previewToken ?? null;
const low = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/[’']/g, "'");

async function resolve(userId: string, table: 'own_accounts' | 'own_categories', input: string, type?: string) {
  const extra = table === 'own_categories' ? ' AND NOT deleted AND type = $2' : ' AND NOT hidden';
  const { rows } = await pool.query(`SELECT id, name FROM ${table} WHERE user_id = $1${extra}`, table === 'own_categories' ? [userId, type] : [userId]);
  const hit = rows.filter((r: any) => r.id === input || low(r.name) === low(input));
  if (hit.length === 1) return hit[0] as { id: string; name: string };
  throw new Error(`${table === 'own_accounts' ? 'рахунок' : 'стаття'} «${input}» ${hit.length ? 'неоднозначн' + (table === 'own_accounts' ? 'ий' : 'а') : 'не знайден' + (table === 'own_accounts' ? 'ий' : 'а')}`);
}

export async function addItem(userId: string, noteId: string, i: number, it: Json): Promise<string> {
  // «запам'ятай»: {"type":"rule","account":"Приват","amount":"15","date":"2026-12-15","note":"Парковка","category":"Транспорт"}
  if (it.type === 'rule') {
    const acc = await resolve(userId, 'own_accounts', String(it.account ?? ''));
    const cat = it.category ? await resolve(userId, 'own_categories', String(it.category), 'expense') : null;
    const note = String(it.note ?? '').trim();
    if (!note) throw new Error('немає коментаря');
    const r = await BTG.learnNote(userId, { accountId: acc.id, amount: String(it.amount ?? ''), date: String(it.date ?? '').slice(0, 10), note, categoryId: cat?.id ?? null });
    return `правило: отримувач «${r.merchant}» → «${note}»${cat ? ' · ' + cat.name : ''}; змінено записів: ${r.changed}`;
  }
  // fix one recorded operation: {"type":"edit","account":"Приват","amount":"180","date":"2026-12-16","match":"Юзикова","category":"Кран-1 УБПР","description"?:"…"}
  if (it.type === 'edit') {
    const acc = await resolve(userId, 'own_accounts', String(it.account ?? ''));
    const kind = it.kind === 'income' ? 'income' : 'expense';
    const cat = it.category ? await resolve(userId, 'own_categories', String(it.category), kind) : null;
    const date = String(it.date ?? '').slice(0, 10);
    const { rows } = await pool.query(`SELECT id, description FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND account_id = $2 AND type = $3
      AND floor(amount) = floor($4::numeric) AND op_date = $5::date AND ($6::text IS NULL OR description ILIKE '%' || $6 || '%')`,
      [userId, acc.id, kind, String(it.amount ?? '').replace(',', '.'), date, it.match ? String(it.match) : null]);
    if (rows.length !== 1) throw new Error(rows.length ? `таких записів ${rows.length} — уточніть` : 'такого запису не знайшов');
    const description = it.description != null ? String(it.description) : undefined;
    await OWN.editTransaction(userId, rows[0].id, { categoryId: cat?.id, description });
    await BTG.followEdit(userId, rows[0].id, { categoryId: cat?.id, description });
    return `змінено: ${acc.name} ${it.amount} «${rows[0].description}»${cat ? ' → ' + cat.name : ''}${description != null ? ' · коментар «' + description + '»' : ''}`;
  }
  // a transfer between his own accounts: {"type":"transfer","from":"Моно","to":"Кредо","amount":"18932","date":"2026-12-16","amountTo"?: for FX, "description"?}
  if (it.type === 'transfer') {
    const amount = String(it.amount ?? '').replace(/\s/g, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error(`сума «${it.amount}» не число`);
    const date = String(it.date ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('дата має бути YYYY-MM-DD');
    const from = await resolve(userId, 'own_accounts', String(it.from ?? ''));
    const to = await resolve(userId, 'own_accounts', String(it.to ?? ''));
    const amountTo = it.amountTo ? String(it.amountTo).replace(/\s/g, '').replace(',', '.') : undefined;
    if (!it.force) {
      const dup = await pool.query(`SELECT 1 FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL AND from_account_id = $2 AND to_account_id = $3 AND amount = $4::numeric AND op_date = $5::date
        UNION ALL SELECT 1 FROM talko_transfer_log WHERE user_id = $1 AND pending_archive AND from_account_id = $2 AND to_account_id = $3 AND amount = $4::numeric AND op_date = $5::date`,
        [userId, from.id, to.id, amount, date]).catch(() => ({ rows: [] as any[] }));
      if (dup.rows.length) throw new Error(`схоже, переказ ${from.name} → ${to.name} ${amount} за ${date} вже є в застосунку — не записано`);
    }
    const desc = String(it.description ?? '').trim();
    const r = await OWN.transfer(userId, { fromAccountId: from.id, toAccountId: to.id, amount, amountTo, description: desc, date }, 'claude');
    if (r.status !== 'saved') throw new Error('переказ не записано');
    return `записано переказ: ${from.name} → ${to.name} · ${amount} · ${date}`;
  }
  const type = it.type === 'income' ? 'income' : it.type === 'expense' ? 'expense' : null;
  if (!type) throw new Error('type має бути expense або income');
  const amount = String(it.amount ?? '').replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error(`сума «${it.amount}» не число`);
  const date = String(it.date ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('дата має бути YYYY-MM-DD');
  const acc = await resolve(userId, 'own_accounts', String(it.account ?? ''));
  const cat = await resolve(userId, 'own_categories', String(it.category ?? ''), type);
  const id = `cl_${noteId}_${i}`.slice(0, 120);
  const had = await pool.query('SELECT 1 FROM own_tx WHERE user_id = $1 AND id = $2', [userId, id]);
  if (had.rows.length) return `вже записано: ${acc.name} ${amount}`;
  if (!it.force) {
    const dup = await pool.query(`SELECT description FROM own_tx WHERE user_id = $1 AND deleted_at IS NULL AND account_id = $2 AND type = $3 AND amount = $4::numeric AND op_date = $5::date LIMIT 1`,
      [userId, acc.id, type, amount, date]);
    if (dup.rows.length) throw new Error(`схоже, вже є в застосунку («${dup.rows[0].description}») — не записано`);
  }
  const cur = (await pool.query('SELECT currency FROM own_accounts WHERE user_id = $1 AND id = $2', [userId, acc.id])).rows[0].currency;
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, account_id, category_id, description, counterparty, op_date, source)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'',$9,'claude') ON CONFLICT DO NOTHING`, [userId, id, type, amount, cur, acc.id, cat.id, String(it.description ?? '').slice(0, 500), date]);
  return `записано: ${acc.name} · ${cat.name} · ${amount} ${cur} · ${date}`;
}

const busy = new Set<string>();
export async function poll(userId: string) {
  if (busy.has(userId) || !(await OWN.isOwn(userId))) return;
  busy.add(userId);
  try {
    const r = await talko(userId, 'talko_journal_search', { query: 'GOK-INBOX', limit: 50 });
    const notes = (r.entries ?? r.results ?? r.items ?? []) as Json[];
    for (const n of notes) {
      const id = String(n.entryId ?? n.id ?? '');
      const full = id ? await talko(userId, 'talko_journal_get_entries', { entryId: id }) : n;
      const e = full.entry ?? full.entries?.[0] ?? full;
      const text = String(e.text ?? e.originalText ?? e.original ?? '');
      const m = text.match(/GOK-INBOX\s*(\{[\s\S]*\})/);
      if (!id || !m) continue;
      const lines: string[] = [];
      try {
        const body = JSON.parse(m[1]);
        const items: Json[] = Array.isArray(body.items) ? body.items : [];
        for (let i = 0; i < items.length; i++) {
          try { lines.push(`${i + 1}. ${await addItem(userId, id, i, items[i])}`); }
          catch (err: any) { lines.push(`${i + 1}. ПОМИЛКА: ${err?.message ?? err}`); }
        }
      } catch { lines.push('ПОМИЛКА: не JSON'); }
      await talko(userId, 'talko_journal_create', { requestId: cryptoUuid(id), text: `GOK-RESULT ${id}\n${lines.join('\n')}`, topics: ['gok-result'] }).catch((er) => console.error('inbox result', er?.message));
      // the inbox note goes once handled (its id keeps a retry from writing twice anyway)
      const version = String(e.version ?? n.version ?? e.expectedVersion ?? e.updatedAt ?? '');
      let d = await talko(userId, 'talko_journal_delete', { entryId: id, expectedVersion: version, confirmed: true }).catch(() => ({}) as Json);
      const t = tokenOf(d);
      if (t) d = await talko(userId, 'talko_journal_delete', { entryId: id, expectedVersion: version, confirmed: true, confirmationToken: t, confirmationReason: 'Оброблено застосунком «Гроші ОК»' }).catch((er) => ({ error: er?.message }));
      if (!d?.deleted) console.error('inbox delete', id, JSON.stringify(d).slice(0, 300));
    }
  } catch (e: any) { console.error('claude inbox', e?.message ?? e); }
  finally { busy.delete(userId); }
}

/** A stable UUID from the note id (so the result note is never written twice). */
function cryptoUuid(seed: string) {
  const h = [...seed].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 2166136261).toString(16).padStart(8, '0');
  const hex = (h + Buffer.from(seed).toString('hex') + '0'.repeat(32)).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function startClaudeInbox() {
  const tick = async () => {
    const { rows } = await pool.query('SELECT user_id FROM own_mode WHERE enabled').catch(() => ({ rows: [] as any[] }));
    for (const r of rows) await poll(r.user_id);
  };
  setTimeout(tick, 20_000);
  setInterval(tick, 60_000);
}
