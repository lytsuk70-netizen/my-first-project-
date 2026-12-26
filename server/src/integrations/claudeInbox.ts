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
  const extra = table === 'own_categories' ? ' AND NOT deleted AND NOT archived AND type = $2' : ' AND NOT hidden AND NOT archived';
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
  // TALKO's built-in folders in the app's books: {"type":"talkocats"} lists them with how many operations use each;
  // {"type":"talkocats","apply":true} deletes them (soft) — only when no operation uses any of them (19.12 Юрій «повидаляй», after his «так»)
  if (it.type === 'talkocats') {
    const { rows } = await pool.query(`SELECT c.id, c.name, c.type, c.parent_id,
        (SELECT count(*)::int FROM own_tx t WHERE t.user_id = c.user_id AND t.category_id = c.id AND t.deleted_at IS NULL) AS n
      FROM own_categories c WHERE c.user_id = $1 AND NOT c.deleted AND c.id ~ '^(exp|inc)_' ORDER BY c.type, COALESCE(c.parent_id, c.id), c.parent_id NULLS FIRST, c.name`, [userId]);
    const used = rows.filter((r: any) => r.n > 0);
    const list = rows.map((r: any) => `${r.type === 'income' ? 'дохід' : 'витрата'} · ${r.parent_id ? '   ' : '📁 '}${r.name} · операцій ${r.n}`).join('\n');
    if (!it.apply) return `TALKO-статей у застосунку: ${rows.length}, з операціями: ${used.length}\n${list}`;
    if (used.length) throw new Error(`не видалено: є операції в ${used.map((r: any) => r.name).join(', ')}`);
    const d = await pool.query("UPDATE own_categories SET deleted = true WHERE user_id = $1 AND NOT deleted AND id ~ '^(exp|inc)_'", [userId]);
    return `видалено статей TALKO: ${d.rowCount}`;
  }
  // Юрій 19.12 («так» on the card): remove the app's categories from TALKO itself. {"type":"talkodel","ids":["…"]} — in the given order
  // (children before folders); each one through TALKO's own preview + confirmation; TALKO refuses one that still has operations.
  if (it.type === 'talkodel') {
    const ids: string[] = Array.isArray(it.ids) ? it.ids.map(String).filter((x: string) => /^[A-Za-z0-9]{15,25}$/.test(x) && !/^(exp|inc)_/.test(x)) : [];
    if (!ids.length) throw new Error('немає ids');
    let ok = 0; const bad: string[] = [];
    for (const id of ids) {
      try {
        const tokIn = (r: Json): string | null => r.confirmationToken ?? r.approvalId ?? r.preview?.confirmationToken
          ?? (JSON.stringify(r).match(/(mcpc_[A-Za-z0-9]+)/)?.[1] ?? null);
        let r: Json = await talko(userId, 'talko_delete_category', { categoryId: id });
        // this connection first gets a plain preview with a fingerprint: the same call with it asks for the confirmation
        for (let k = 0; k < 2 && !tokIn(r) && (r.fingerprint || r.preview?.fingerprint); k++) {
          if (Array.isArray(r.blockers) && r.blockers.length) throw new Error('TALKO не дає: ' + JSON.stringify(r.blockers).slice(0, 150));
          r = await talko(userId, 'talko_delete_category', { categoryId: id, fingerprint: r.fingerprint ?? r.preview?.fingerprint, ...(k ? { confirmed: true } : {}) });
        }
        if (r.deleted) { ok++; continue; }
        const tok = tokIn(r);
        if (!tok) throw new Error('TALKO не дав підтвердження: ' + JSON.stringify(r).slice(0, 150));
        let t: string | null = tok;
        for (let round = 0; t && round < 3; round++) {
          r = await talko(userId, 'talko_delete_category', { categoryId: id, confirmationToken: t, confirmationReason: 'Юрій 19.12: прибрати статті «Гроші ОК» з TALKO', ...(r.preview?.fingerprint || r.fingerprint ? { fingerprint: r.preview?.fingerprint ?? r.fingerprint } : {}) });
          t = r.requiresConfirmation ? tokIn(r) : null;
        }
        if (r.requiresConfirmation || r.error) throw new Error('не підтверджено: ' + JSON.stringify(r).slice(0, 150));
        ok++;
      } catch (e: any) { bad.push(`${id}: ${String(e?.message ?? e).slice(0, 120)}`); }
    }
    // check in TALKO itself what is really gone (the first run counted previews as done)
    const left = new Set(((await talko(userId, 'talko_list_finance_categories', {})).categories ?? []).map((c: Json) => String(c.id)));
    const still = ids.filter((x) => left.has(x));
    return `видалено з TALKO статей: ${ids.length - still.length} з ${ids.length} (перевірено в TALKO), відповідей «ок» ${ok}${still.length ? '\nЛИШИЛИСЬ: ' + still.join(', ') : ''}${bad.length ? '\nПомилки:\n' + bad.slice(0, 20).join('\n') : ''}`;
  }
  // read-only check of one account: {"type":"audit","account":"Приват","from":"2026-12-15"} → exact balance, bank notices (with the bank's balance), app entries
  if (it.type === 'audit') {
    const acc = await resolve(userId, 'own_accounts', String(it.account ?? ''));
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(it.from ?? '')) ? String(it.from) : new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    const all = await OWN.accounts(userId, true);
    const me = (all.accounts as any[]).find((a) => a.id === acc.id);
    const exact = (await pool.query(`SELECT (a.opening_balance
        + COALESCE((SELECT sum(CASE WHEN t.type = 'income' THEN t.amount ELSE -t.amount END) FROM own_tx t WHERE t.user_id = a.user_id AND t.account_id = a.id AND t.deleted_at IS NULL AND NOT COALESCE(t.no_cash, false)), 0)
        + COALESCE((SELECT sum(COALESCE(r.amount_to, r.amount)) FROM own_transfers r WHERE r.user_id = a.user_id AND r.to_account_id = a.id AND r.deleted_at IS NULL), 0)
        - COALESCE((SELECT sum(r.amount) FROM own_transfers r WHERE r.user_id = a.user_id AND r.from_account_id = a.id AND r.deleted_at IS NULL), 0))::text AS b
      FROM own_accounts a WHERE a.user_id = $1 AND a.id = $2`, [userId, acc.id]).catch((e) => ({ rows: [{ b: 'помилка ' + e.message }] }))).rows[0]?.b;
    const out = [`РАХУНОК ${acc.name}: застосунок показує ${me?.balance}, точно ${exact}`];
    const bank = await pool.query(`SELECT to_char(occurred_at AT TIME ZONE 'Europe/Kyiv', 'DD.MM HH24:MI') AS t, type, amount, status, talko_id, substring(raw from 'Бал\.?\s*([-\d\s.,]+)') AS bal
      FROM bank_inbox WHERE user_id = $1 AND account_id = $2 AND occurred_at >= $3::date ORDER BY occurred_at`, [userId, acc.id, from]);
    out.push('БАНК (час · тип · сума · статус · залишок у банку · id):');
    for (const b of bank.rows) out.push(`${b.t} · ${b.type} · ${b.amount} · ${b.status} · ${(b.bal ?? '').trim()} · ${b.talko_id ?? ''}`);
    const tx = await pool.query(`SELECT id, to_char(op_date, 'DD.MM') AS d, type, amount::text AS amount, source, left(description, 40) AS d2, to_char(created_at AT TIME ZONE 'Europe/Kyiv', 'DD.MM HH24:MI') AS c
      FROM own_tx WHERE user_id = $1 AND account_id = $2 AND deleted_at IS NULL AND op_date >= $3::date ORDER BY op_date, created_at`, [userId, acc.id, from]);
    out.push('ЗАСТОСУНОК (дата · тип · сума · джерело · коментар · створено · id):');
    for (const t of tx.rows) out.push(`${t.d} · ${t.type} · ${t.amount} · ${t.source} · ${t.d2} · ${t.c} · ${t.id}`);
    const tr = await pool.query(`SELECT to_char(op_date, 'DD.MM') AS d, from_account_id = $2 AS out, amount::text AS amount, amount_to::text AS amount_to, left(description, 30) AS d2
      FROM own_transfers WHERE user_id = $1 AND (from_account_id = $2 OR to_account_id = $2) AND deleted_at IS NULL AND op_date >= $3::date ORDER BY op_date, created_at`, [userId, acc.id, from]);
    out.push('ПЕРЕКАЗИ:');
    for (const t of tr.rows) out.push(`${t.d} · ${t.out ? 'з рахунку' : 'на рахунок'} · ${t.out ? t.amount : (t.amount_to ?? t.amount)} · ${t.d2}`);
    return out.join('\n');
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
  } catch (e: any) { if (!/TALKO не підключено/.test(String(e?.message ?? e))) console.error('claude inbox', e?.message ?? e); } // 26.12: TALKO is off on purpose, so this isn't an error to log every minute
  finally { busy.delete(userId); }
}

/** A stable UUID from the note id (so the result note is never written twice). */
function cryptoUuid(seed: string) {
  const h = [...seed].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 2166136261).toString(16).padStart(8, '0');
  const hex = (h + Buffer.from(seed).toString('hex') + '0'.repeat(32)).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function startClaudeInbox() {
  // the user list is read from the database every 6 hours only, so the free database can sleep between notes
  let users: string[] = []; let at = 0;
  const tick = async () => {
    if (!users.length || Date.now() - at > 6 * 3600_000) {
      const { rows } = await pool.query('SELECT user_id FROM own_mode WHERE enabled').catch(() => ({ rows: [] as any[] }));
      users = rows.map((r: any) => r.user_id); at = rows.length ? Date.now() : 0;
    }
    for (const u of users) await poll(u);
  };
  setTimeout(tick, 20_000);
  setInterval(tick, 60_000);
}
