/**
 * One-time door for four archived categories of «Деньги ОК» with their entries of 2015–2016 (Юрій 24.12). It accepts only the one prepared file: the file
 * itself is the key, its SHA-256 is pinned here. It answers with counts and fingerprints, never with entries or balances.
 * Closes by itself on 26.12 and is removed from the code once the history is in.
 */
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import * as BK from '../backup.js';
import { importOld, oldStatus } from './oldHistory.js';

const FILE = 'cdc31db314b3ff0f1242c2a4fac44522e1a4fb663163be0360120f7d9f850a5f';
const CLOSES = Date.parse('2026-12-26T00:00:00Z');
let busy = false;

export const isTheFile = (body: unknown, sha = FILE, now = Date.now()) =>
  now < CLOSES && createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex') === sha;

/** Fingerprints of everything entered in the app itself (all columns), without the imported rows and the calculated opening balances. */
export async function prints(userId: string) {
  const q: Record<string, string> = {
    operations: "SELECT to_jsonb(x)::text j FROM own_tx x WHERE user_id = $1 AND source <> 'dengi-ok'",
    oldOperations: "SELECT to_jsonb(x)::text j FROM own_tx x WHERE user_id = $1 AND source = 'dengi-ok' AND COALESCE(category_id, '') NOT LIKE 'old\\_%'",
    transfers: "SELECT to_jsonb(x)::text j FROM own_transfers x WHERE user_id = $1 AND id NOT LIKE 'dt\\_%'",
    categories: 'SELECT to_jsonb(x)::text j FROM own_categories x WHERE user_id = $1 AND id NOT LIKE \'old\\_%\'',
    accounts: "SELECT (to_jsonb(x) - 'opening_balance')::text j FROM own_accounts x WHERE user_id = $1 AND id NOT LIKE 'old\\_%'",
    files: 'SELECT to_jsonb(x)::text j FROM talko_tx_files x WHERE user_id = $1',
    times: "SELECT to_jsonb(x)::text j FROM talko_tx_time x WHERE user_id = $1 AND talko_id NOT LIKE 'do\\_%'",
  };
  const out: Record<string, { rows: number; print: string }> = {};
  for (const [k, sql] of Object.entries(q)) {
    out[k] = (await pool.query(`SELECT count(*)::int AS rows, md5(COALESCE(string_agg(md5(j), '' ORDER BY j), '')) AS print FROM (${sql}) s`, [userId])).rows[0];
  }
  return out;
}

export async function once(body: unknown, mode: string) {
  if (busy) return { ok: false, error: 'busy' };
  busy = true;
  try {
    const { rows } = await pool.query('SELECT m.user_id FROM own_mode m WHERE m.enabled AND EXISTS (SELECT 1 FROM own_accounts a WHERE a.user_id = m.user_id)');
    if (rows.length !== 1) return { ok: false, error: `users: ${rows.length}` };
    const userId = String(rows[0].user_id);
    const before = await prints(userId);
    let result: Record<string, unknown> = {};
    if (mode === 'check' || mode === 'apply') {
      // importOld itself compares every balance before and after, and rolls everything back on a difference
      const { balances, ...r } = await importOld(userId, body, mode === 'apply') as any;
      result = r;
    }
    if (mode === 'apply') await BK.markDirty(userId);
    const after = await prints(userId);
    return { ok: true, mode, result, status: await oldStatus(userId), same: JSON.stringify(before) === JSON.stringify(after), before, after };
  } finally { busy = false; }
}
