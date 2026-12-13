/** TALKO mode: the app reads and writes through TALKO's MCP API (here an in-memory fake TALKO). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL_3 ?? 'postgres://finance:finance@localhost:5432/finance_test3';
process.env.APP_SECRET = 'test-secret-talko';
process.env.TALKO_ENTITY_IDS = 'all'; // test fixture accounts carry no legal entity
const { pool } = await import('../src/db.ts');
const { migrate } = await import('../src/migrate.ts');
const { createApp } = await import('../src/app.ts');
const TK = await import('../src/integrations/talko.ts');

// ---- fake TALKO ----
let ghostAdd = false; // TALKO answers «ok» with an id, but the entry is not there
let talkoDown = false; // simulates TALKO refusing writes
const calls: Array<{ name: string; args: any }> = [];
const accounts = [
  { id: 'acc_privat', name: 'Приват', type: 'card', currency: 'UAH', balance: 20021, openingBalance: 22419 },
  { id: 'acc_usd', name: 'БанкА', type: 'bank', currency: 'USD', balance: 264825.56, openingBalance: 264825.56 },
];
const txs = Array.from({ length: 250 }, (_, i) => ({ id: `t${String(i).padStart(3, '0')}`, type: i % 10 === 0 ? 'income' : 'expense', amount: 10.1, currency: 'UAH', amountBase: 10.1, baseCurrency: 'UAH', description: `op ${i}`, accountId: 'acc_privat', categoryId: i % 10 === 0 ? 'inc' : 'food', categoryName: i % 10 === 0 ? 'Особисті доходи' : 'Продукти', date: `2026-11-${String(1 + (i % 17)).padStart(2, '0')}T00:00:00Z` }));
const reply = (o: any, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(o) }], isError });
TK.setTalkoFactory(async (_url, key) => ({
  close: async () => {},
  callTool: async (name, args) => {
    calls.push({ name, args });
    if (talkoDown && name === 'talko_add_transaction') return reply({ ok: false, code: 'ACTION_FAILED', message: 'TALKO недоступний' }, true);
    if (key !== 'talko-key-1234567890') return reply({ ok: false, code: 'UNAUTHORIZED', message: 'Невірний ключ' }, true);
    switch (name) {
      case 'talko_whoami': return reply({ companyId: 'c1', companyName: 'Правильний вибір', baseCurrency: 'UAH', role: 'owner' });
      case 'talko_list_finance_accounts': return reply({ accounts, baseCurrency: 'UAH', totalsByCurrency: { UAH: 20021, USD: 264825.56 }, totalBase: 11000000 });
      case 'talko_list_finance_categories': return reply({ categories: [{ id: 'food', name: 'Продукти', type: 'expense', parentId: 'pers' }, { id: 'inc', name: 'Особисті доходи', type: 'income', parentId: '' }] });
      case 'talko_list_projects': return reply({ projects: [{ id: 'pv5', name: 'ПВ-5' }] });
      case 'talko_list_finance_transactions': {
        const start = args.cursor ? Number(args.cursor) : 0;
        const sel = txs.filter((t) => (!args.accountId || t.accountId === args.accountId) && (!args.type || t.type === args.type) && (!args.categoryId || t.categoryId === args.categoryId)
          && (!args.dateFrom || t.date.slice(0, 10) >= args.dateFrom) && (!args.dateTo || t.date.slice(0, 10) <= args.dateTo));
        const page = sel.slice(start, start + (args.limit ?? 100));
        return reply({ transactions: page, hasMore: start + page.length < sel.length, nextCursor: String(start + page.length) });
      }
      case 'talko_add_transaction':
        if (!args.confirmationToken) return reply({ needsConfirmation: true, confirmationToken: 'tok-1', preview: `Витрата ${args.amount} UAH` });
        assert.equal(args.confirmationToken, 'tok-1');
        if (ghostAdd) return reply({ ok: true, id: 'ghost-tx-0000000' }); // TALKO says ok, but nothing is in its list
        { const id = txs.some((t) => t.id === 'new-tx') ? 'new-tx-' + txs.length : 'new-tx';
          txs.push({ id, type: args.type, amount: args.amount, currency: 'UAH', amountBase: args.amount, baseCurrency: 'UAH', description: args.description, accountId: args.accountId, categoryId: args.categoryId, categoryName: '', date: (args.date ?? new Date().toISOString().slice(0, 10)) + 'T00:00:00Z' });
          return reply({ ok: true, id }); }
      case 'talko_edit_transaction': return reply({ ok: true, id: args.transactionId });
      case 'talko_transfer_between_accounts':
        if (args.date && !args.dryRun) return reply({ ok: false, message: 'Прев\u2019ю дії не пройшло: Перекази заднім числом вимкнені або цей проєкт не дозволений.' }); // 13.12: a plain answer, not an error
        if (args.date) return reply({ ok: false, code: 'ACTION_FAILED', message: 'Помилка: Перекази заднім числом вимкнені або цей проєкт не дозволений.' }, true);
        if (args.dryRun) return reply({ dryRun: true, before: 20021, after: 19021 });
        return reply({ ok: true, transferId: 'tr-1' });
      default: return reply({ ok: false, code: 'UNKNOWN', message: 'unknown tool' }, true);
    }
  },
}));

let base = ''; let cookie = ''; let server: any;
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(base + '/api' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'groshi-ok', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  return { status: res.status, data: await res.json() } as any;
}
const ok = async (m: string, p: string, b?: unknown) => { const r = await api(m, p, b); assert.ok(r.status < 300, `${m} ${p} -> ${r.status} ${JSON.stringify(r.data)}`); return r.data; };

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(false);
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await ok('POST', '/auth/register', { email: 'me@example.com', password: 'secret123' });
});
after(async () => { server.close(); await pool.end(); });

test('connect: bad key rejected, good key switches the app to TALKO and hides the key', async () => {
  assert.equal((await api('POST', '/talko/connect', { url: 'http://evil.example.com/mcp', apiKey: 'talko-key-1234567890' })).status, 400); // https only
  assert.equal((await api('POST', '/talko/connect', { url: 'https://talko.example.com/mcp', apiKey: 'wrong-key-1234567890' })).status, 400);
  const st = await ok('POST', '/talko/connect', { url: 'https://talko.example.com/mcp', apiKey: 'talko-key-1234567890' });
  assert.equal(st.companyName, 'Правильний вибір');
  assert.equal((await ok('GET', '/settings')).data_source, 'talko');
  const raw = (await pool.query("SELECT secret_enc FROM integrations WHERE kind='talko'")).rows[0].secret_enc;
  assert.ok(!raw.includes('talko-key'));
  assert.ok(!JSON.stringify(await ok('GET', '/talko/status')).includes('talko-key'));
});

test('reads: accounts with exact decimals, all pages of operations newest first, report', async () => {
  const a = await ok('GET', '/talko/accounts');
  assert.deepEqual(a.accounts.map((x: any) => x.balance), ['20021.00', '264825.56']);
  assert.deepEqual(a.totalsByCurrency, { UAH: '20021.00', USD: '264825.56' });
  const t = await ok('GET', '/talko/transactions?from=2026-11-01&to=2026-11-30');
  assert.equal(t.items.length, 250); // two pages merged
  assert.ok(t.items[0].occurredAt >= t.items[249].occurredAt);
  const r = await ok('GET', '/talko/report?from=2026-11-01&to=2026-11-30');
  assert.equal(r.expense.total, '2272.50'); // 225 × 10.10 exactly
  assert.equal(r.income.total, '252.50');
  assert.equal(r.expense.byCategory[0].name, 'Продукти');
});

test('writes: nothing is recorded in TALKO without the second, confirmed call', async () => {
  calls.length = 0;
  const p = await ok('POST', '/talko/transactions', { type: 'expense', amount: '560', accountId: 'acc_privat', categoryId: 'food', description: 'Mastak' });
  assert.equal(p.status, 'needs_confirmation');
  assert.equal(p.confirmationToken, 'tok-1');
  const s = await ok('POST', '/talko/transactions', { type: 'expense', amount: '560', accountId: 'acc_privat', categoryId: 'food', description: 'Mastak', confirmationToken: p.confirmationToken });
  assert.equal(s.status, 'saved');
  assert.equal(calls.filter((c) => c.name === 'talko_add_transaction').length, 2);
  const tp = await ok('POST', '/talko/transfers', { fromAccountId: 'acc_privat', toAccountId: 'acc_usd', amount: '1000', amountTo: '23.80' });
  assert.equal(tp.status, 'needs_confirmation');
  assert.equal(calls.at(-1)!.args.dryRun, true);
  const ts = await ok('POST', '/talko/transfers', { fromAccountId: 'acc_privat', toAccountId: 'acc_usd', amount: '1000', amountTo: '23.80', confirmationToken: tp.confirmationToken });
  assert.equal(ts.status, 'saved');
  assert.equal(calls.at(-1)!.args.amountTo, 23.8);
  // today's transfer goes without a date; an older one refused by TALKO goes as of now, its day kept in the comment
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
  assert.equal((await ok('POST', '/talko/transfers', { fromAccountId: 'acc_privat', toAccountId: 'acc_usd', amount: '5', amountTo: '0.12', date: today, confirmationToken: 'dry-run-ok' })).status, 'saved');
  assert.equal(calls.at(-1)!.args.date, undefined);
  assert.equal((await ok('POST', '/talko/transfers', { fromAccountId: 'acc_privat', toAccountId: 'acc_usd', amount: '5', amountTo: '0.12', date: '2026-11-03', description: 'Обмін', confirmationToken: 'dry-run-ok' })).status, 'saved');
  assert.equal(calls.at(-1)!.args.date, undefined);
  assert.equal(calls.at(-1)!.args.description, 'Обмін (від 03.11)');
  assert.equal((await api('POST', '/talko/transactions', { type: 'expense', amount: '-5', accountId: 'acc_privat', categoryId: 'food' })).status, 400);
});

test('disconnect returns the app to local mode', async () => {
  await ok('DELETE', '/talko');
  assert.equal((await ok('GET', '/settings')).data_source, 'local');
  assert.equal((await api('GET', '/talko/accounts')).status, 400);
});

test('backup to Google Drive: script with the key, link checked, copy holds TALKO operations and the phone queue', async () => {
  const http = await import('node:http');
  const got: any[] = [];
  // like Google: POST runs the script and answers 302 → the result is read with GET
  const g = http.createServer((q, r) => {
    if (q.method === 'POST') { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { got.push(JSON.parse(b)); r.writeHead(302, { Location: '/result' }); r.end(); }); return; }
    r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ ok: true, files: got.length }));
  }).listen(0);
  const port = (g.address() as AddressInfo).port;
  await ok('POST', '/talko/connect', { url: 'https://talko.example.com/mcp', apiKey: 'talko-key-1234567890' });
  const st = await ok('GET', '/backup');
  assert.equal(st.connected, false);
  const key = st.script.match(/TOKEN = '([^']+)'/)[1];
  assert.equal((await api('POST', '/backup', { url: 'https://evil.example.com/x' })).status, 400);
  await ok('POST', '/backup/phone', { ops: [{ id: 'op1', kind: 'transfer', body: { amount: '4900' } }] });
  // the real link is script.google.com; here it points at the fake Google
  await pool.query("UPDATE drive_backup SET url = $1", [`http://127.0.0.1:${port}/exec`]);
  const r = await ok('POST', '/backup/now');
  assert.equal(r.ok, true);
  assert.equal(got.length, 1);
  assert.equal(got[0].token, key);
  assert.match(got[0].name, /^groshi-ok_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.json$/);
  const data = JSON.parse(got[0].content);
  assert.equal(data.transactions.length, r.operations);
  assert.ok(data.transactions.length >= 250);
  assert.equal(data.phoneQueue[0].body.amount, '4900');
  assert.ok(data.accounts.accounts.length >= 2);
  const st2 = await ok('GET', '/backup');
  assert.equal(st2.connected, true); assert.ok(st2.lastAt); assert.equal(st2.lastError, null);
  g.close();
});

test('bank payment goes into the app first; TALKO down never holds it back, the archive gets it later once', async () => {
  const BTG = await import('../src/integrations/bankTelegram.ts');
  const uid = (await pool.query('SELECT id FROM users LIMIT 1')).rows[0].id;
  await ok('POST', '/talko/connect', { url: 'https://talko.example.com/mcp', apiKey: 'talko-key-1234567890' });
  const add = async (msg: number, amount: string) => (await pool.query("INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, type, amount, currency, merchant, account_id) VALUES ($1,'c',$2,$3,'expense',$4,'UAH','Zeekr','acc_privat') RETURNING id", [uid, msg, 'raw ' + msg, amount])).rows[0].id;
  talkoDown = true;
  const id = await add(901, '100.00');
  const r = await BTG.save(uid, id, { categoryId: 'food' });
  assert.equal(r.status, 'saved'); assert.equal(r.talkoId, null);
  let inbox = await ok('GET', '/bank-inbox');
  let it = inbox.find((x: any) => x.id === id);
  assert.equal(it.status, 'saved'); assert.equal(it.talkoId, null); assert.ok(it.archiveError);
  talkoDown = false;
  const before = calls.filter((c) => c.name === 'talko_add_transaction').length;
  await BTG.archivePending();
  await BTG.archivePending(); // a second run writes nothing more
  inbox = await ok('GET', '/bank-inbox');
  it = inbox.find((x: any) => x.id === id);
  assert.match(it.talkoId, /^new-tx/); assert.equal(it.archiveError, null);
  assert.equal(calls.filter((c) => c.name === 'talko_add_transaction' && c.args.confirmationToken).length - calls.slice(0, before).filter((c) => c.name === 'talko_add_transaction' && c.args.confirmationToken).length, 1);
  // a comment/category changed in the app after archiving reaches the archive too
  await pool.query("UPDATE bank_inbox SET note = 'мийка', category_id = 'inc', archive_dirty = true WHERE id = $1", [id]);
  it = (await ok('GET', '/bank-inbox')).find((x: any) => x.id === id);
  assert.equal(it.archiveDirty, true);
  await BTG.archivePending();
  const ed = calls.filter((c) => c.name === 'talko_edit_transaction').at(-1)!;
  assert.equal(ed.args.transactionId, it.talkoId); assert.equal(ed.args.categoryId, 'inc'); assert.match(ed.args.description, /^мийка — Zeekr \(\d\d:\d\d\)$/);
  assert.equal((await ok('GET', '/bank-inbox')).find((x: any) => x.id === id).archiveDirty, false);
});

test('an entry TALKO says it saved but does not list is NOT «saved»: the phone keeps it and sends again', async () => {
  ghostAdd = true;
  const r = await api('POST', '/talko/transactions', { type: 'expense', amount: '777', accountId: 'acc_privat', categoryId: 'food', description: 'ghost', autoConfirm: true, clientId: 'ghost-1' });
  assert.equal(r.status, 503);
  ghostAdd = false;
  const r2 = await ok('POST', '/talko/transactions', { type: 'expense', amount: '777', accountId: 'acc_privat', categoryId: 'food', description: 'ghost', autoConfirm: true, clientId: 'ghost-2', retry: true });
  assert.equal(r2.status, 'saved');
  assert.ok(txs.some((t) => t.id === r2.id && t.description === 'ghost'));
  // sent once more (e.g. answer lost): the same entry, no duplicate
  const r3 = await ok('POST', '/talko/transactions', { type: 'expense', amount: '777', accountId: 'acc_privat', categoryId: 'food', description: 'ghost', autoConfirm: true, clientId: 'ghost-3', retry: true });
  assert.equal(r3.id, r2.id);
  assert.equal(txs.filter((t) => t.description === 'ghost').length, 1);
});
