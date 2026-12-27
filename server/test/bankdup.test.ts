/** 27.12 Юрій «обов'язково звертав увагу на дату та час»: a bank payment is a duplicate only when date AND time agree. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL_3 ?? 'postgres://finance:finance@localhost:5432/finance_test3';
process.env.APP_SECRET = 'test-secret-bankdup';
const { pool } = await import('../src/db.ts');
const { migrate } = await import('../src/migrate.ts');
const TK = await import('../src/integrations/talko.ts');
const OWN = await import('../src/integrations/own.ts');
const BT = await import('../src/integrations/bankTelegram.ts');

TK.setTalkoFactory(async () => ({ close: async () => {}, callTool: async () => ({ content: [{ type: 'text', text: '{}' }], isError: false }) }) as any);

const U = '00000000-0000-4000-8000-0000000d0b1e';
let n = 0;
async function notice(raw: string, at: string, amount: string, chat = 'c') {
  const { rows } = await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at, type, amount, currency, merchant, account_id, category_id, status)
    VALUES ($1,$2,$3,$4,$5,'expense',$6,'UAH','X','mono','k','pending') RETURNING id`, [U, chat, ++n, raw, at, amount]);
  return BT.save(U, rows[0].id, { categoryId: 'k', type: 'expense', accountId: 'mono', remember: false });
}
before(async () => {
  await migrate();
  for (const t of ['bank_inbox', 'own_tx', 'own_transfers', 'own_accounts', 'own_categories', 'own_mode']) await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [U]);
  await pool.query('DELETE FROM users WHERE id = $1', [U]);
  await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'bankdup@test', 'x')", [U]);
  await TK.configureTalko(U, 'http://localhost/talko', 'key-1234567890');
  await OWN.setOwn(U, true);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'mono','Моно','UAH')", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'k','Нік','expense')", [U]);
});
after(async () => { await pool.query('DELETE FROM users WHERE id = $1', [U]); await pool.end(); });

test('Mono: the same payee and sum on other days, or a minute apart, are separate payments', async () => {
  const raw = 'monobank −150.00 ₴ Никита Сыночек';
  assert.equal((await notice(raw, '2026-12-23T16:01:32Z', '150.00', 'mono')).status, 'saved');
  assert.equal((await notice(raw, '2026-12-26T13:54:51Z', '150.00', 'mono')).status, 'saved');
  assert.equal((await notice(raw, '2026-12-26T13:55:40Z', '150.00', 'mono')).status, 'saved');
});

test('Приват: the very same notice twice is one payment; another time is a new one', async () => {
  const a = '-20₴ Авто. Мий сам\n4*55 14:43\nБал. 16 593.84₴';
  assert.equal((await notice(a, '2026-12-26T12:43:52Z', '20')).status, 'saved');
  assert.equal((await notice(a, '2026-12-26T12:50:00Z', '20', 'bot:1')).status, 'dup', 'forwarded copy of the same notice');
  assert.equal((await notice('-20₴ Авто. Мий сам\n4*55 14:46\nБал. 16 573.84₴', '2026-12-26T12:46:19Z', '20')).status, 'saved');
  // the same text on another day (no balance shown) is not the same payment
  assert.equal((await notice('-35₴ Кафе. Jolly\n4*55 08:35', '2026-12-20T06:35:00Z', '35')).status, 'saved');
  assert.equal((await notice('-35₴ Кафе. Jolly\n4*55 08:35', '2026-12-22T06:35:00Z', '35')).status, 'saved');
});

test('entered by hand: a duplicate only when its time is within an hour of the bank time', async () => {
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date) VALUES
    ($1,'hand1','expense',500,'mono','k','Подарунок','2026-12-24'), ($1,'hand2','expense',700,'mono','k','Квіти','2026-12-24')`, [U]);
  await pool.query(`INSERT INTO talko_tx_time (user_id, talko_id, at) VALUES ($1,'hand1','2026-12-24T08:10:00Z'), ($1,'hand2','2026-12-24T08:10:00Z')`, [U]);
  assert.equal((await notice('monobank −500.00 ₴ Магазин', '2026-12-24T08:30:00Z', '500.00', 'mono')).status, 'dup', '20 minutes apart: the same payment');
  assert.equal((await notice('monobank −700.00 ₴ Квіткова', '2026-12-24T15:00:00Z', '700.00', 'mono')).status, 'saved', '7 hours apart: another payment');
});

test('balance check: a difference with the bank is told once, and when it is gone', async () => {
  const BC = await import('../src/integrations/balanceCheck.ts');
  assert.deepEqual(BC.balanceIn('-120₴ Ресторани, кафе, бари. Кондитерська\n4*55 13:43\nБал. 12 981.9₴'), { card: 'картка 4*55', bal: 12981.9 });
  assert.deepEqual(BC.balanceIn('Кредобанк −101.00 UAH · залишок 367.00'), { card: 'SMS', bal: 367 });
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency, opening_balance) VALUES ($1,'pr','Приват','UAH',1000)", [U]);
  const old = new Date(Date.now() - 3600_000).toISOString();
  await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at, type, amount, currency, merchant, account_id, category_id, status)
    VALUES ($1,'c',9001,'-50₴ Кафе. X\n4*55 10:00\nБал. 950₴',$2,'expense','50','UAH','X','pr','k','dup')`, [U, old]);
  const pr = (o: string[]) => o.filter((l) => l.includes('Приват'));
  let out = pr(await BC.checkBalances(U, true));
  assert.equal(out.length, 1); assert.match(out[0], /Приват.*у банку 950,00.*у застосунку 1[\s\u00a0\u202f]?000,00.*різниця 50,00/);
  assert.equal(pr(await BC.checkBalances(U, true)).length, 0, 'the same difference is not repeated');
  await pool.query("INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date) VALUES ($1,'cafe','expense',50,'pr','k','Кафе','2026-12-27')", [U]);
  out = pr(await BC.checkBalances(U, true));
  assert.equal(out.length, 1); assert.match(out[0], /✅ Приват/);
});
