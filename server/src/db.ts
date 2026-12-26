import pg from 'pg';
import dns from 'node:dns';
import net from 'node:net';

// Render has no outbound IPv6: try IPv4 first and give each address time, so a new database host
// is not lost to a race between address families (that showed up as ETIMEDOUT with an empty message).
dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);

// BIGINT (int8) -> JS bigint, NUMERIC -> string, DATE -> 'YYYY-MM-DD' string. Never floats for money.
pg.types.setTypeParser(20, (v) => BigInt(v));
pg.types.setTypeParser(1700, (v) => v);
pg.types.setTypeParser(1082, (v) => v);

/**
 * The address may be pasted with extras (psql '…', quotes, DATABASE_URL=…): keep only the postgres://… part.
 * 25.12: if a new address was pasted next to the old one, the LAST one wins; DB_PASSWORD (optional) replaces
 * the password inside it, so after a password reset only the password itself has to be pasted.
 */
function dbUrl(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) return 'postgres://finance:finance@localhost:5432/finance';
  const all = raw.match(/postgres(?:ql)?:\/\/.*?(?=postgres(?:ql)?:\/\/|[\s'"`]|$)/g);
  let url = all?.length ? all[all.length - 1] : raw.trim();
  let pw = process.env.DB_PASSWORD?.trim().replace(/^['"]|['"]$/g, '');
  // a whole address or a «PGPASSWORD=…» line pasted instead of the password itself: take only the password
  if (pw && /postgres(?:ql)?:\/\//.test(pw)) { try { pw = decodeURIComponent(new URL(pw.match(/postgres(?:ql)?:\/\/[^\s'"`]+/)![0]).password); } catch { /* keep */ } }
  else if (pw && /PASSWORD\s*=/.test(pw)) pw = pw.replace(/^.*PASSWORD\s*=\s*/s, '').split(/\s/)[0].replace(/^['"]|['"]$/g, '');
  if (pw) { try { const u = new URL(url); u.password = encodeURIComponent(pw); url = u.toString(); } catch { /* keep */ } }
  return url;
}

/** What is wrong with the address, without showing it: for /api/health. */
export const dbUrlCheck = (() => {
  try {
    const u = new URL(dbUrl());
    const pw = decodeURIComponent(u.password);
    return { passwordLength: pw.length, passwordStars: /^\*+$/.test(pw), nonLatin: /[^\x00-\x7f]/.test(dbUrl()), urls: (process.env.DATABASE_URL?.match(/postgres(?:ql)?:\/\//g) ?? []).length, dbPasswordVar: !!process.env.DB_PASSWORD, database: u.pathname };
  } catch { return { parse: false }; }
})();

/** Host of the database (no password), shown on /api/health when it cannot be reached. */
export const dbHost = (() => { try { return new URL(dbUrl()).host; } catch { return '?'; } })();

export const pool = new pg.Pool({
  connectionString: dbUrl(),
  max: 10,
  connectionTimeoutMillis: 20_000, // a sleeping or unreachable database answers with an error instead of hanging
});

export type Db = pg.PoolClient | pg.Pool;

/** Runs fn inside a SERIALIZABLE-safe transaction: everything commits together or nothing does. */
export async function withTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function audit(c: Db, userId: string, entity: string, entityId: string, action: string, before: unknown, after: unknown) {
  const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
  await c.query(
    'INSERT INTO audit_log (user_id, entity, entity_id, action, before, after) VALUES ($1,$2,$3,$4,$5,$6)',
    [userId, entity, entityId, action, json(before), json(after)],
  );
}
