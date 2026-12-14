/** TALKO business accounts (ФОП / ПВ / Баня) fed from the app's own books: plan first, then sync without duplicates. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL_3 ?? 'postgres://finance:finance@localhost:5432/finance_test3';
process.env.APP_SECRET = 'test-secret-mirror';
const { pool } = await import('../src/db.ts');
const { migrate } = await import('../src/migrate.ts');
const TK = await import('../src/integrations/talko.ts');
const OWN = await import('../src/integrations/own.ts');
const MIR = await import('../src/integrations/talkoMirror.ts');

const docs = new Map<string, any>();
let seq = 0;
const calls: string[] = [];
const reply = (o: any) => ({ content: [{ type: 'text', text: JSON.stringify(o) }], isError: false });
TK.setTalkoFactory(async () => ({
  close: async () => {},
  callTool: async (name: string, a: any) => {
    calls.push(name);
    if (name === 'talko_whoami') return reply({ companyId: 'c', companyName: 'C', baseCurrency: 'UAH', role: 'owner' });
    if (name === 'talko_list_finance_transactions') return reply({ transactions: [...docs.values()].filter((t) => !a.dateFrom || t.date.slice(0, 10) >= a.dateFrom), hasMore: false });
    if (!a.confirmationToken) return reply({ requiresConfirmation: true, confirmationToken: 'mcpc_x' });
    if (name === 'talko_add_transaction') { const id = 'T' + String(++seq).padStart(19, '0'); docs.set(id, { id, ...a, date: a.date + 'T00:00:00Z' }); return reply({ id }); }
    if (name === 'talko_edit_transaction') { const d = docs.get(a.transactionId); Object.assign(d, { amount: a.amount, description: a.description, date: a.date + 'T00:00:00Z' }); return reply({ ok: true }); }
    if (name === 'talko_delete_transaction') { docs.delete(a.transactionId); return reply({ ok: true }); }
    return reply({});
  },
}) as any);

const U = '00000000-0000-4000-8000-00000000a11a';
const KREDO = 'kredoAAAAAAAAAAAAAAA';
const FOP = 'finance_1794994003011_tQ2bFQOaNMnBGttCBfYt';
before(async () => {
  await migrate();
  for (const t of ['own_tx', 'own_transfers', 'own_accounts', 'own_categories', 'own_mode', 'talko_mirror', 'talko_mirror_state']) await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [U]);
  await pool.query('DELETE FROM users WHERE id = $1', [U]);
  await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'mirror@test', 'x')", [U]);
  await TK.configureTalko(U, 'http://localhost/talko', 'key-1234567890');
  await OWN.setOwn(U, true);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,$2,'Кредо','UAH'), ($1,$3,'ФОП','UAH'), ($1,'tx_personal','Мої гроші','UAH')", [U, KREDO, FOP]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'qorwyBRx8XMzyAAUo3LR','ПВ-3','expense'), ($1,'cat_banya','Баня','expense'), ($1,'food','Харчі','expense'), ($1,'inc4','Комерція 4','income')", [U]);
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date, no_cash) VALUES
    ($1,'tx_1','expense',5000,$2,'qorwyBRx8XMzyAAUo3LR','Оренда землі','2026-12-04',false),
    ($1,'tx_2','expense',300,$2,'cat_banya','Дрова','2026-12-10',false),
    ($1,'tx_3','expense',90,$2,'food','Кава','2026-12-10',false),
    ($1,'tx_4','income',31915,$3,'inc4','Зінчук','2026-12-04',false),
    ($1,'fin_old','expense',700,$2,'qorwyBRx8XMzyAAUo3LR','BAS','2025-01-01',true)`, [U, KREDO, FOP]);
  await pool.query("INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, op_date) VALUES ($1,'tr_1',$2,'tx_personal',30000,'2026-12-11')", [U, FOP]);
});
after(async () => { await pool.query('DELETE FROM users WHERE id = $1', [U]); await pool.end(); });

test('plan lists the right documents and writes nothing', async () => {
  const p = await MIR.plan(U);
  const by = Object.fromEntries(p.targets.map((t: any) => [t.key, t]));
  assert.equal(by.pv3.count, 2); // expense + «Внесок власника»
  assert.equal(by.pv3.expense, '5000.00'); assert.equal(by.pv3.income, '5000.00');
  assert.equal(by.banya.count, 2);
  assert.equal(by.fop.count, 2); // Зінчук + payout transfer
  assert.equal(by.fop.expense, '30000.00');
  assert.equal(calls.filter((c) => c !== 'talko_whoami').length, 0);
});

test('sync writes once, follows edits and deletes', async () => {
  assert.equal(await MIR.sync(U), undefined); // not enabled yet → nothing
  await MIR.enable(U);
  const r1: any = await MIR.sync(U);
  assert.deepEqual(r1.errors, []);
  assert.equal(r1.created, 6);
  assert.equal(docs.size, 6);
  const pv3 = [...docs.values()].filter((d) => d.accountId === MIR.TARGETS[1].account);
  assert.equal(pv3.length, 2);
  assert.ok(pv3.every((d) => d.projectId === 'gS3t3gabbj5oeTe0KgQe'));
  const banya = [...docs.values()].find((d) => d.type === 'expense' && d.accountId === MIR.TARGETS.find((t) => t.key === 'banya')!.account);
  assert.equal(banya.categoryId, 'fbmtr6RLKLo82AupK6lW');
  // again: nothing new
  const r2: any = await MIR.sync(U);
  assert.equal(r2.created + r2.edited + r2.deleted, 0);
  // the amount changes in the app → edited in TALKO (both the expense and its contribution)
  await pool.query("UPDATE own_tx SET amount = 5500 WHERE user_id = $1 AND id = 'tx_1'", [U]);
  const r3: any = await MIR.sync(U);
  assert.equal(r3.edited, 2);
  assert.equal([...docs.values()].filter((d) => Number(d.amount) === 5500).length, 2);
  // deleted in the app → gone from TALKO
  await pool.query("UPDATE own_tx SET deleted_at = now() WHERE user_id = $1 AND id = 'tx_2'", [U]);
  const r4: any = await MIR.sync(U);
  assert.equal(r4.deleted, 2);
  assert.equal(docs.size, 4);
});
