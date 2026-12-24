/**
 * Backup copies on Юрій's own Google Drive (10.12.2026): not for reading — for restoring everything if the app breaks.
 * A small Google Apps Script that Юрій puts on his account receives a JSON file and saves it in the folder
 * «Гроші ОК — копії» (the newest 90 are kept). A copy is made after changes (checked every 20 minutes) and at least daily.
 */
import { randomBytes } from 'node:crypto';
import { roundAllowed } from './dbUsage.js';
import { pool } from './db.js';
import * as TK from './integrations/talko.js';
import { packOld } from './integrations/oldHistory.js';
import { IntegrationError } from './integrations/http.js';

const FOLDER = 'Гроші ОК — копії';

async function row(userId: string) {
  const { rows } = await pool.query('SELECT url, token, dirty, last_at, last_size, last_error FROM drive_backup WHERE user_id = $1', [userId]);
  if (rows[0]) return rows[0];
  const token = randomBytes(24).toString('base64url');
  await pool.query('INSERT INTO drive_backup (user_id, token) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, token]);
  return (await pool.query('SELECT url, token, dirty, last_at, last_size, last_error FROM drive_backup WHERE user_id = $1', [userId])).rows[0];
}

export function script(token: string) {
  return `// «Гроші ОК» — резервні копії на ваш Google Диск
const TOKEN = '${token}';
const FOLDER = '${FOLDER}';
const KEEP = 90;
function doPost(e) {
  const b = JSON.parse(e.postData.contents);
  if (b.token !== TOKEN) return out({ ok: false, error: 'forbidden' });
  const it = DriveApp.getFoldersByName(FOLDER);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER);
  const file = folder.createFile(b.name, b.content, 'application/json');
  const all = [];
  const files = folder.getFiles();
  while (files.hasNext()) all.push(files.next());
  all.sort((x, y) => y.getDateCreated() - x.getDateCreated());
  all.slice(KEEP).forEach((f) => f.setTrashed(true));
  return out({ ok: true, id: file.getId(), files: Math.min(all.length, KEEP) });
}
function doGet() { return out({ ok: true, app: 'groshi-ok-backup' }); }
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
`;
}

export async function status(userId: string) {
  const r = await row(userId);
  return { connected: !!r.url, url: r.url, lastAt: r.last_at, lastSize: r.last_size, lastError: r.last_error, folder: FOLDER, script: script(r.token) };
}

export async function setUrl(userId: string, url: string) {
  await row(userId);
  await pool.query('UPDATE drive_backup SET url = $2, dirty = true, last_error = NULL WHERE user_id = $1', [userId, url]);
  return run(userId); // the first copy at once: it also proves the link works
}

export async function markDirty(userId: string) { await pool.query('UPDATE drive_backup SET dirty = true WHERE user_id = $1 AND NOT dirty', [userId]).catch(() => {}); }

export async function savePhone(userId: string, ops: unknown[]) {
  const js = JSON.stringify(ops);
  const r = await pool.query('INSERT INTO phone_snapshot (user_id, ops, at) VALUES ($1,$2::jsonb,now()) ON CONFLICT (user_id) DO UPDATE SET ops = EXCLUDED.ops, at = now() WHERE phone_snapshot.ops IS DISTINCT FROM EXCLUDED.ops RETURNING 1', [userId, js]);
  if (r.rowCount) await markDirty(userId);
}

const kyivStamp = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d).replace(' ', '_').replace(':', '-');

/** Everything needed to rebuild the app: TALKO's operations and transfers, balances, categories, what only the phone has, app tables. */
export async function build(userId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const [accounts, categories, tx, transfers, q] = await Promise.all([
    TK.accounts(userId, true), TK.categories(userId, true), TK.transactions(userId, { from: '2000-01-01', to: today, max: 20000, withHistory: true, noOld: true }), TK.listTransfers(userId, { noOld: true }).catch((e: any) => ({ error: String(e?.message ?? e) })),
    Promise.all([
      pool.query('SELECT ops, at FROM phone_snapshot WHERE user_id = $1', [userId]),
      pool.query('SELECT talko_id, from_account_id, to_account_id, amount::text, amount_to::text, description, op_date FROM talko_transfer_log WHERE user_id = $1 ORDER BY op_date, id', [userId]),
      pool.query('SELECT talko_id, name, url, content_type, created_at FROM talko_tx_files WHERE user_id = $1 ORDER BY id', [userId]),
      pool.query('SELECT talko_id, at FROM talko_tx_time WHERE user_id = $1 AND talko_id NOT LIKE \'do\\_%\'', [userId]),
      pool.query('SELECT key, type, category_id FROM payee_rules WHERE user_id = $1', [userId]).catch(() => ({ rows: [] })),
      pool.query("SELECT id, raw, type, amount, currency, merchant, occurred_at, account_id, category_id, status, talko_id FROM bank_inbox WHERE user_id = $1 AND occurred_at > now() - interval '60 days' ORDER BY id", [userId]),
      pool.query('SELECT data FROM voice_learn WHERE user_id = $1', [userId]).catch(() => ({ rows: [] as any[] })),
    ]),
  ]);
  const old = await packOld(userId);
  const [phone, tlog, files, times, rules, inbox, voice] = q;
  // photos/scans kept in the app's own database go into the copy too (while the copy stays a sensible size)
  const own = await pool.query('SELECT id, name, content_type, length(data)::int AS size FROM own_files WHERE user_id = $1 ORDER BY id', [userId]).catch(() => ({ rows: [] as any[] }));
  const total = own.rows.reduce((a: number, f: any) => a + f.size, 0);
  const ownFiles = total <= 20_000_000
    ? (await pool.query('SELECT id, name, content_type, encode(data, \'base64\') AS data FROM own_files WHERE user_id = $1 ORDER BY id', [userId])).rows
    : own.rows.map((f: any) => ({ ...f, data: null, note: 'завеликі для однієї копії' }));
  return {
    app: 'Гроші ОК', kind: 'backup', version: 1, createdAt: new Date().toISOString(),
    note: 'Резервна копія для відновлення: усі операції й перекази, залишки (з початковими), статті, файли, а також записи, що були лише на телефоні (phoneQueue).',
    accounts, categories, transactions: tx.items, transactionsComplete: tx.complete,
    transfers: Array.isArray(transfers) ? transfers : [], transfersError: Array.isArray(transfers) ? null : (transfers as any).error,
    phoneQueue: phone.rows[0]?.ops ?? [], phoneQueueAt: phone.rows[0]?.at ?? null,
    transferLog: tlog.rows, files: files.rows, ownFiles, times: times.rows, payeeRules: rules.rows, bankInbox: inbox.rows, voiceLearn: voice.rows[0]?.data ?? {},
    oldHistory: old.operations || old.transfers ? { from: 'Деньги ОК', operations: old.operations, transfers: old.transfers, gzip: old.z } : null,
  };
}

export async function run(userId: string) {
  const r = await row(userId);
  if (!r.url) throw new IntegrationError('Google Диск ще не підключено', 400);
  await pool.query('UPDATE drive_backup SET dirty = false WHERE user_id = $1', [userId]); // changes during the copy make it dirty again
  try {
    const data = await build(userId);
    const content = JSON.stringify(data);
    const name = `groshi-ok_${kyivStamp(new Date())}.json`;
    const res = await fetch(r.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: r.token, name, content }), redirect: 'follow', signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    let ans: any = null; try { ans = JSON.parse(text); } catch { /* html error page */ }
    if (!res.ok || !ans?.ok) throw new Error(ans?.error === 'forbidden' ? 'скрипт має інший ключ — вставте скрипт з застосунку ще раз' : `Google відповів ${res.status}${ans ? '' : ' (перевірте, що доступ до скрипта — «Усі»)'}`);
    await pool.query('UPDATE drive_backup SET last_at = now(), last_size = $2, last_error = NULL WHERE user_id = $1', [userId, content.length]);
    return { ok: true, name, size: content.length, operations: data.transactions.length + (data.oldHistory?.operations ?? 0), files: ans.files };
  } catch (e: any) {
    await pool.query('UPDATE drive_backup SET dirty = true, last_error = $2 WHERE user_id = $1', [userId, String(e?.message ?? e).slice(0, 300)]);
    throw new IntegrationError('Копію не збережено: ' + (e?.message ?? e), 502);
  }
}

/** After changes (checked hourly) and at least once a day. */
export function startScheduler() {
  const tick = async () => {
    if (!roundAllowed('backup')) return;
    const { rows } = await pool.query("SELECT user_id FROM drive_backup WHERE url IS NOT NULL AND (dirty OR last_at IS NULL OR last_at < now() - interval '24 hours')").catch(() => ({ rows: [] as any[] }));
    for (const x of rows) await run(x.user_id).catch((e) => console.error('[backup]', e?.message ?? e));
  };
  const safe = () => { tick().catch((e) => console.error('[backup] round', e?.message ?? e)); };
  setTimeout(() => { safe(); setInterval(safe, 60 * 60_000).unref(); }, 60_000).unref();
}
