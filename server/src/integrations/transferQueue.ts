/**
 * Transfers are recorded in the app first (14.12, Юрій: «в мобільному додатку миттєво має зберігатися»): the row goes
 * into talko_transfer_log at once and counts in the balances; the TALKO archive gets it in the background, never twice
 * (an earlier write is looked for first).
 */
import { pool } from '../db.js';
import { roundAllowed } from '../dbUsage.js';
import * as TK from './talko.js';
import * as OWN from './own.js';

type Body = { fromAccountId: string; toAccountId: string; amount: string; amountTo?: string; description?: string; date?: string };

/** Saves the transfer in the app (once per clientId) and starts the archive write. */
export async function saveFirst(userId: string, b: Body & { clientId?: string }) {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
  const day = b.date && b.date.slice(0, 10) <= today ? b.date.slice(0, 10) : today;
  if (b.clientId) {
    const had = await pool.query('SELECT id FROM talko_transfer_log WHERE user_id = $1 AND client_id = $2', [userId, b.clientId]);
    if (had.rows.length) { kick(userId); return { status: 'saved' as const, id: 'log:' + had.rows[0].id }; }
  }
  const { rows } = await pool.query(
    `INSERT INTO talko_transfer_log (user_id, talko_id, from_account_id, to_account_id, amount, amount_to, description, op_date, client_id, pending_archive)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, $7::date, $8, true) ON CONFLICT DO NOTHING RETURNING id`,
    [userId, b.fromAccountId, b.toAccountId, b.amount, b.amountTo ?? null, b.description ?? '', day, b.clientId ?? null]);
  kick(userId);
  return { status: 'saved' as const, id: rows[0] ? 'log:' + rows[0].id : undefined };
}

/** Balance changes of transfers saved in the app but not in the archive yet: accountId → delta. */
export async function pendingDeltas(userId: string): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  const { rows } = await pool.query('SELECT from_account_id, to_account_id, amount::float8 AS a, amount_to::float8 AS t FROM talko_transfer_log WHERE user_id = $1 AND pending_archive', [userId]).catch(() => ({ rows: [] as any[] }));
  for (const r of rows) {
    m.set(r.from_account_id, (m.get(r.from_account_id) ?? 0) - Number(r.a));
    m.set(r.to_account_id, (m.get(r.to_account_id) ?? 0) + Number(r.t ?? r.a));
  }
  return m;
}

const busy = new Set<string>();
/** Sends the user's waiting transfers to the archive (oldest first). */
export async function archiveTransfers(userId: string) {
  if (busy.has(userId)) return;
  // TALKO is being given up (13–14.12): no more transfer writes or previews there (they piled up as requests in TALKO's
  // assistant chat). The transfers wait in the app and go into the app's own books right after the switch.
  if (!(await OWN.isOwn(userId)) && process.env.TALKO_ARCHIVE_WRITES !== '1') return;
  busy.add(userId);
  try {
    const { rows } = await pool.query("SELECT id, from_account_id, to_account_id, amount::text, amount_to::text, description, to_char(op_date, 'YYYY-MM-DD') AS date FROM talko_transfer_log WHERE user_id = $1 AND pending_archive ORDER BY id", [userId]);
    for (const r of rows) {
      const body: Body = { fromAccountId: r.from_account_id, toAccountId: r.to_account_id, amount: r.amount, ...(r.amount_to ? { amountTo: r.amount_to } : {}), ...(r.description ? { description: r.description } : {}), date: r.date };
      try {
        // an earlier try may have reached the archive although its answer was lost: never a second copy
        const had = await TK.findTransfer(userId, body).catch(() => null);
        let id: string | null = had ? String(had.id) : null;
        if (!id) {
          let x: any = await TK.transfer(userId, body);
          for (let i = 0; i < 4 && x.status === 'needs_confirmation'; i++) x = await TK.transfer(userId, body, x.confirmationToken);
          if (x.status !== 'saved') throw new Error(String(x.preview?.message ?? x.preview?.note ?? 'архів не підтвердив'));
          id = String(x.result?.transferId ?? x.result?.id ?? x.result?.transfer?.id ?? '') || null;
          if (!id) { const hit = await TK.findTransfer(userId, body).catch(() => null); id = hit ? String(hit.id) : null; }
          if (!id) throw new Error('архів не повернув переказ');
        }
        // the archive's row and the app's row are one transfer now (it shows once, and balances count it once)
        await pool.query('UPDATE talko_transfer_log SET talko_id = $2, pending_archive = false, archive_error = NULL WHERE id = $1', [r.id, id]);
        TK.forgetTransfers(userId);
      } catch (e: any) {
        await pool.query('UPDATE talko_transfer_log SET archive_error = $2 WHERE id = $1', [r.id, String(e?.message ?? e).slice(0, 300)]).catch(() => {});
        console.error('[transfer-archive]', r.id, e?.message ?? e);
      }
    }
  } finally { busy.delete(userId); }
}
function kick(userId: string) { setTimeout(() => { archiveTransfers(userId).catch((e) => console.error('[transfer-archive]', e?.message ?? e)); }, 100); }

/** Every 10 minutes: whatever still waits goes to the archive again. */
export function startTransferArchiver() {
  const tick = async () => {
    if (!roundAllowed('transfer-archive')) return;
    try {
      const { rows } = await pool.query('SELECT DISTINCT user_id FROM talko_transfer_log WHERE pending_archive');
      for (const r of rows) await archiveTransfers(r.user_id);
    } catch (e: any) { console.error('[transfer-archive] round', e?.message ?? e); }
  };
  setTimeout(() => { tick(); setInterval(tick, 60 * 60_000).unref(); }, 60_000).unref();
}
