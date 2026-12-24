/** History of «Деньги ОК» (23.12): only older days come in, balances never move, Drive copies and TALKO stay right. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL_3 ?? 'postgres://finance:finance@localhost:5432/finance_test3';
process.env.APP_SECRET = 'test-secret-old';
const { pool } = await import('../src/db.ts');
const { migrate } = await import('../src/migrate.ts');
const OWN = await import('../src/integrations/own.ts');
const OLD = await import('../src/integrations/oldHistory.ts');
const TKR = await import('../src/integrations/talko.ts');
const MIR = await import('../src/integrations/talkoMirror.ts');
const BK = await import('../src/backup.ts');
const { restoreFromCopy } = await import('../src/integrations/ownRestore.ts');

const U = '00000000-0000-4000-8000-0000000001d0';
const V = '00000000-0000-4000-8000-0000000001d1';
const PV3 = 'qorwyBRx8XMzyAAUo3LR';
const wipe = async () => {
  for (const t of ['own_tx', 'own_transfers', 'own_accounts', 'own_categories', 'own_projects', 'own_mode', 'talko_tx_time']) await pool.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [[U, V]]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [[U, V]]);
};
const file = () => ({
  app: 'Гроші ОК', kind: 'old-history', version: 1,
  accounts: [{ id: 'pb', name: 'Приват', currency: 'UAH' }, { id: 'other-id', name: 'БанкА', currency: 'USD' }, { id: 'old_bonus', name: 'Бонус', currency: 'UAH', create: true }],
  categories: [{ id: PV3, name: 'ПВ-3', type: 'expense' }, { id: 'x', name: 'Дивіденди', type: 'income' }],
  tx: [
    ['do_1', '2015-06-20 21:03', 0, '100.5', 0, 0, 'Паркан'],
    ['do_2', '2020-01-01', 1, '5000', 0, 1, ''],
    ['do_3', '2021-03-02 08:15', 0, '40', 2, 0, 'Бонуси'],
    ['do_4', '2026-11-16 10:00', 0, '77', 0, 0, 'вже в застосунку'],
    ['do_5', '2026-11-17 10:00', 0, '999', 0, 0, 'новіше за початок'],
  ],
  transfers: [['dt_1', '2019-05-05 12:00', '100', '2700', 1, 0, 'обмін'], ['dt_2', '2019-06-05', '40', null, 0, 2, '']],
});
const bal = async (u = U) => Object.fromEntries((await OWN.accounts(u)).accounts.map((a: any) => [a.name, a.balance]));

before(async () => {
  await migrate(); await wipe();
  await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1,'old@test','x'), ($2,'old2@test','x')", [U, V]);
  await OWN.setOwn(U, true);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency, opening_balance) VALUES ($1,'pb','Приват','UAH',1000.25), ($1,'usd','БанкА','USD',500)", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,$2,'ПВ-3','expense'), ($1,'div','Дивіденди','income')", [U, PV3]);
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date) VALUES
    ($1,'tx_new','expense',50,'pb',$2,'Нове','2026-12-01'), ($1,'tx_early','expense',77,'pb',$2,'Мій коментар','2026-11-16')`, [U, PV3]);
});
after(async () => { await wipe(); await pool.end(); });

test('the check shows real figures and writes nothing', async () => {
  const r: any = await OLD.importOld(U, file(), false);
  assert.deepEqual([r.operations, r.transfers, r.twins, r.later, r.created], [3, 2, 1, 1, ['Бонус']]);
  assert.deepEqual(await OLD.oldStatus(U), { operations: 0, transfers: 0 });
  assert.equal((await OWN.accounts(U)).accounts.length, 2);
});

test('import keeps balances and everything entered in the app; a second import adds nothing', async () => {
  const b = await bal();
  await OLD.importOld(U, file(), true);
  assert.deepEqual(await bal(), { ...b, 'Бонус': '0.00' });
  const mine = (await pool.query("SELECT description FROM own_tx WHERE user_id = $1 AND source <> 'dengi-ok' ORDER BY id", [U])).rows.map((r: any) => r.description);
  assert.deepEqual(mine, ['Мій коментар', 'Нове']);
  const again: any = await OLD.importOld(U, file(), true);
  assert.deepEqual([again.operations, again.transfers, again.already], [0, 0, 5]);
  assert.deepEqual(await bal(), { ...b, 'Бонус': '0.00' });
  assert.equal((await OWN.accounts(U)).firstDay, '2015-06-20');
  assert.equal((await OWN.transactions(U, { from: '2015-01-01', to: '2015-12-31' })).items[0].comment, 'Паркан');
  assert.equal((await OWN.transactions(U, { noOld: true })).items.length, 2);
  assert.equal((await OWN.listTransfers(U, { from: '2019-01-01', to: '2019-12-31' })).length, 2);
});

test('old operations never go to TALKO', async () => {
  const { docs } = await MIR.desired(U);
  assert.ok(docs.length > 0); assert.ok(docs.every((d) => !/^d[ot]_/.test(d.ownId)));
});

test('a Drive copy holds the old history and restores it with the same balances', async () => {
  const copy = JSON.parse(JSON.stringify(await BK.build(U)));
  assert.equal(copy.transactions.length, 2); assert.equal(copy.oldHistory.operations, 3); assert.equal(copy.transactionsComplete, true);
  const r = await restoreFromCopy(V, copy);
  assert.equal(r.ok, true, r.mismatches.join()); assert.deepEqual(await bal(V), await bal());
  assert.deepEqual(await OLD.oldStatus(V), { operations: 3, transfers: 2 });
  const t = (await pool.query("SELECT to_char(at AT TIME ZONE 'Europe/Kyiv','HH24:MI') AS t FROM talko_tx_time WHERE user_id = $1 AND talko_id = 'do_1'", [V])).rows[0];
  assert.equal(t.t, '21:03');
});

test('removing the old history leaves the app as it was', async () => {
  const b = await bal(); delete (b as any)['Бонус'];
  const r = await OLD.removeOld(U);
  assert.deepEqual([r.operations, r.transfers], [3, 2]);
  assert.deepEqual(await bal(), b);
  assert.equal((await pool.query("SELECT opening_balance::numeric(20,2) AS o FROM own_accounts WHERE user_id = $1 AND id = 'pb'", [U])).rows[0].o, '1000.25');
});

test('a missing category or a broken file changes nothing', async () => {
  const f = file(); f.categories[1] = { id: 'zzz', name: 'Немає такої', type: 'income' };
  await assert.rejects(OLD.importOld(U, f, true), /немає статті/);
  const g = file(); g.tx[0][3] = '1e9';
  await assert.rejects(OLD.importOld(U, g, true), /пошкоджений/);
  assert.deepEqual(await OLD.oldStatus(U), { operations: 0, transfers: 0 });
});

test('archived categories: created with their old entries, seen in history and reports, never offered to the bot or voice', async () => {
  const f = { ...file(), categories: [{ id: 'old_kafe', name: 'Кафе', type: 'expense', archive: true }], transfers: [],
    tx: [['do_901', '2015-06-21 14:39', 0, '10', 0, 0, ''], ['do_902', '2016-01-05', 0, '35', 2, 0, 'обід']] };
  const b0 = await bal();
  const c0 = await OWN.categories(U);
  const r: any = await OLD.importOld(U, f, true);
  assert.deepEqual([r.operations, r.archived], [2, ['Кафе']]);
  const b1 = await bal(); for (const k of Object.keys(b0)) assert.equal(b1[k], b0[k]);
  assert.deepEqual(await OWN.categories(U), c0);
  const a = (await OWN.categories(U, true)).find((c: any) => c.id === 'old_kafe') as any;
  assert.equal(a.archived, true);
  const y: any = await OWN.transactions(U, { from: '2015-01-01', to: '2015-12-31', type: 'expense', categoryId: 'old_kafe' });
  assert.deepEqual(y.items.map((t: any) => [t.id, t.categoryName]), [['do_901', 'Кафе']]);
  const again: any = await OLD.importOld(U, f, true);
  assert.deepEqual([again.operations, again.archived], [0, []]);
  const copy: any = JSON.parse(JSON.stringify(await BK.build(U)));
  assert.equal(copy.categories.find((c: any) => c.id === 'old_kafe').archived, true);
  await OLD.removeOld(U);
  assert.equal((await OWN.categories(U, true)).some((c: any) => c.id === 'old_kafe'), false);
});

test('any account or category goes into the archive and back: totals, history and reports stay the same', async () => {
  const before = await OWN.accounts(U); const rep = await TKR.report(U, '2015-01-01', '2026-12-31');
  await OWN.archiveAccount(U, 'pb', true);
  assert.equal((await OWN.accounts(U)).accounts.some((a: any) => a.id === 'pb'), false);
  const all = await OWN.accounts(U, true);
  assert.equal(all.accounts.find((a: any) => a.id === 'pb')!.archived, true);
  assert.deepEqual(all.totalsByCurrency, before.totalsByCurrency);
  await OWN.updateCategory(U, PV3, { archived: true }, 'ok');
  assert.equal((await OWN.categories(U)).some((c: any) => c.id === PV3), false);
  assert.deepEqual(await TKR.report(U, '2015-01-01', '2026-12-31'), rep);
  assert.ok((await OWN.transactions(U, { accountId: 'pb', categoryId: PV3 })).items.length > 0);
  // the copy keeps the archive marks and every balance
  const copy: any = await JSON.parse(JSON.stringify(await BK.build(U)));
  for (const x of ['own_tx', 'own_transfers', 'own_accounts', 'own_categories', 'own_projects', 'own_mode', 'talko_tx_time']) await pool.query(`DELETE FROM ${x} WHERE user_id = $1`, [V]);
  const r: any = await restoreFromCopy(V, copy);
  assert.deepEqual(r.mismatches, []);
  assert.equal((await OWN.accounts(V, true)).accounts.find((a: any) => a.id === 'pb')!.archived, true);
  await OWN.archiveAccount(U, 'pb', false); await OWN.updateCategory(U, PV3, { archived: false }, 'ok');
  assert.deepEqual(await OWN.accounts(U), before);
  await assert.rejects(OWN.archiveAccount(U, 'nope', true));
});

test('a folder with live categories inside cannot be archived', async () => {
  const f = await OWN.createCategory(U, { name: 'Папка', type: 'expense' });
  await OWN.createCategory(U, { name: 'Всередині', type: 'expense', parentId: f.id });
  await assert.rejects(OWN.updateCategory(U, f.id, { archived: true }, 'ok'));
});
