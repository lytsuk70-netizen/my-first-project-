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

test('Кредо: a payment whose SMS never came is found from the balances, and its late SMS is not a second one', async () => {
  const SMS = await import('../src/integrations/smsHook.ts');
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'kredo','Кредо','UAH') ON CONFLICT DO NOTHING", [U]);
  const d = new Date(Date.now() - 3600_000);
  const p2 = (x: number) => String(x).padStart(2, '0');
  const stamp = (min: number) => { const t = new Date(d.getTime() + min * 60_000); const k = new Date(t.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' })); return `${p2(k.getDate())}.${p2(k.getMonth() + 1)}.${String(k.getFullYear()).slice(2)} ${p2(k.getHours())}:${p2(k.getMinutes())}`; };
  await SMS.kredoFromText(U, `${stamp(0)} Zarakhuvannia 30900.00 UAH. Zalyshok: 30905.00 UAH.`);
  await SMS.kredoFromText(U, `${stamp(2)} Spysannia 10000.00 UAH. Zalyshok: 20905.00 UAH.`);
  // the 14:05-like SMS is lost; the next one shows the balance went 10 000 further down
  await SMS.kredoFromText(U, `${stamp(9)} Spysannia 5.00 UAH. Zalyshok: 10900.00 UAH.`);
  const gaps = (await pool.query("SELECT raw FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND gap", [U])).rows;
  assert.deepEqual(gaps.map((r) => r.raw), ['Кредобанк −10000.00 UAH · залишок 10905.00']);
  // the lost SMS arrives late after all: the same payment, not a second one
  await SMS.kredoFromText(U, `${stamp(3)} Spysannia 10000.00 UAH. Zalyshok: 10905.00 UAH.`);
  const all = (await pool.query("SELECT raw FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND raw LIKE '%10000.00%'", [U])).rows;
  assert.equal(all.length, 2);
  // a straight chain makes no gap rows
  await SMS.kredoFromText(U, `${stamp(12)} Spysannia 100.00 UAH. Zalyshok: 10800.00 UAH.`);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND gap", [U])).rows[0].n, 1);
});

test('Кредо: two payments of the same sum a minute apart are both kept (30.12, 14:04 and 14:05)', async () => {
  const SMS = await import('../src/integrations/smsHook.ts');
  await pool.query("DELETE FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo'", [U]);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'kredo','Кредо','UAH') ON CONFLICT DO NOTHING", [U]);
  const day = new Date(Date.now() - 2 * 3600_000).toLocaleString('en-GB', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: '2-digit' }).replace(/\//g, '.');
  await SMS.kredoFromText(U, `${day} 09:00 Zarakhuvannia 30900.00 UAH. Zalyshok: 30905.00 UAH.`);
  await SMS.kredoFromText(U, `${day} 09:04 Spysannia 10000.00 UAH. Zalyshok: 20905.00 UAH.`);
  await SMS.kredoFromText(U, `${day} 09:05 Spysannia 10000.00 UAH. Zalyshok: 10905.00 UAH.`);
  await SMS.kredoFromText(U, `${day} 09:05 Spysannia 10000.00 UAH. Zalyshok: 10905.00 UAH.`); // the same SMS sent twice
  const rows = (await pool.query("SELECT raw, gap FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND raw LIKE '%10000.00%' ORDER BY occurred_at", [U])).rows;
  assert.deepEqual(rows.map((r) => [r.raw, r.gap]), [['Кредобанк −10000.00 UAH · залишок 20905.00', false], ['Кредобанк −10000.00 UAH · залишок 10905.00', false]]);
});

test('Кредо: a move card → «Кишеня» (two SMS a moment apart) is no payment and no gap; Кишеня joins the check', async () => {
  const SMS = await import('../src/integrations/smsHook.ts');
  await pool.query("DELETE FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo'", [U]);
  await pool.query("DELETE FROM balance_offsets WHERE user_id = $1", [U]);
  const day = new Date(Date.now() - 2 * 3600_000).toLocaleString('en-GB', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: '2-digit' }).replace(/\//g, '.');
  await SMS.kredoFromText(U, `${day} 09:05 Spysannia 10000.00 UAH. Zalyshok: 10905.00 UAH.`);
  await SMS.kredoFromText(U, `${day} 09:27 Spysannia 10905.00 UAH. Zalyshok: 0.00 UAH.`);
  await SMS.kredoFromText(U, `${day} 09:27 Zarakhuvannia 10905.00 UAH. Zalyshok: 11266.00 UAH.`);
  const live = (await pool.query("SELECT raw FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND (gap OR status IN ('pending','wait'))", [U])).rows;
  assert.deepEqual(live.filter((r) => !/10000/.test(r.raw)), []);
  assert.equal(Number((await pool.query("SELECT amount FROM balance_offsets WHERE user_id = $1 AND account_id = 'kredo'", [U])).rows[0].amount), 11266);
  // the card goes on from 0: a payment after the move is no gap either
  await SMS.kredoFromText(U, `${day} 10:00 Zarakhuvannia 500.00 UAH. Zalyshok: 500.00 UAH.`);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND gap", [U])).rows[0].n, 0);
});

test('own transfer: two runs at the same moment write ONE transfer (01.01 Моно → Кредо 12 500 twice)', async () => {
  await pool.query("DELETE FROM bank_inbox WHERE user_id = $1", [U]);
  await pool.query("DELETE FROM own_transfers WHERE user_id = $1", [U]);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'kr','Кредо','UAH') ON CONFLICT DO NOTHING", [U]);
  const at = new Date(Date.now() - 600_000).toISOString();
  await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at, type, amount, currency, merchant, account_id, status) VALUES
    ($1,'mono',9001,'monobank −12500.00 ₴ Луцюк Юрій Петрович',$2,'expense','12500.00','UAH','Луцюк Юрій Петрович','mono','pending'),
    ($1,'kredo',9002,'Кредобанк +12500.00 UAH · залишок 36266.00',$2,'income','12500.00','UAH','','kr','pending')`, [U, at]);
  await Promise.all([BT.pairTransfers(U), BT.pairTransfers(U), BT.pairTransfers(U)]);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL", [U]);
  assert.equal(rows[0].n, 1);
});

test('01.01: «Кишеня» interest 4 ₴ is written once on Кредо as «Дивіденди»', async () => {
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'div','Дивіденди','income') ON CONFLICT DO NOTHING", [U]);
  await BT.tidyInbox(U);
  await new Promise((r) => setTimeout(r, 50));
  const q = () => pool.query("SELECT amount, account_id, category_id FROM own_tx WHERE user_id = $1 AND description LIKE 'Відсотки%' AND deleted_at IS NULL", [U]);
  const { rows } = await q();
  assert.equal(rows.length, 1); assert.equal(Number(rows[0].amount), 4); assert.equal(rows[0].category_id, 'div');
});

test('reports: each currency at its year average — his own exchanges first, else NBU (kept); any of ₴ $ €', async () => {
  const FX = await import('../src/integrations/fx.ts');
  let calls = 0;
  FX._setNbuFetch(async (cc, year) => { calls++; return year === 2025 && cc === 'EUR' ? { rate: 49, days: 250 } : year === 2025 && cc === 'USD' ? { rate: 41, days: 250 } : null; });
  await pool.query("DELETE FROM fx_year");
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'usd','БанкА','USD'),($1,'eur','БанкЕ','EUR') ON CONFLICT DO NOTHING", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'inv','Інвестиції','expense') ON CONFLICT DO NOTHING", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type, parent_id) VALUES ($1,'inv2','Інвестиції інші','expense','inv') ON CONFLICT DO NOTHING", [U]);
  // his exchanges in 2025: sold 1000 $ for 42 000 ₴ and 1000 $ for 44 000 ₴ → 43; an absurd pair is ignored
  await pool.query(`INSERT INTO own_transfers (user_id, id, from_account_id, to_account_id, amount, amount_to, op_date) VALUES
    ($1,'x1','usd','mono',1000,42000,'2025-03-01'), ($1,'x2','usd','mono',1000,44000,'2025-09-01'), ($1,'x3','usd','mono',1000,1000,'2025-10-01')`, [U]);
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, currency, amount_base, account_id, category_id, op_date) VALUES
    ($1,'s1','expense',10600,'USD',NULL,'usd','inv2','2025-02-05'),
    ($1,'s2','expense',15000,'USD',678618,'usd','inv2','2025-12-14'),
    ($1,'s3','expense',1130,'EUR',NULL,'eur','inv','2025-04-19'),
    ($1,'s4','expense',100.5,'UAH',NULL,'mono','inv2','2025-04-20')`, [U]);
  const r = await OWN.stats(U, { from: '2025-01-01', to: '2025-12-31', type: 'expense', unit: 'month' });
  // $ at 43 (his exchanges): 455 800 + 645 000; € at NBU 49: 55 370; 100.5 → 101
  assert.equal(r.total, (455800 + 645000 + 55370 + 101).toFixed(2));
  assert.equal((r.yearRates[0] as any).USD.source, 'app');
  assert.equal((r.yearRates[0] as any).EUR.source, 'nbu');
  const before = calls;
  const f = await OWN.stats(U, { from: '2025-01-01', to: '2025-12-31', type: 'expense', unit: 'year', cats: ['inv'] });
  assert.equal(f.total, r.total);
  assert.equal(calls, before, 'a past year rate is kept, not fetched again');
  // in dollars: dollar operations as they are, € → ₴ → $, ₴ → $
  const d = await OWN.stats(U, { from: '2025-01-01', to: '2025-12-31', type: 'expense', unit: 'year', cur: 'USD' });
  assert.equal(d.total, (10600 + 15000 + Math.round(1130 * 49 / 43) + Math.round(100.5 / 43)).toFixed(2));
  const acc = await OWN.stats(U, { from: '2025-01-01', to: '2025-12-31', type: 'expense', unit: 'year', accounts: ['eur'], cur: 'EUR' });
  assert.equal(acc.total, '1130.00');
});

test('reports: several periods at once count only the chosen ones', async () => {
  await pool.query(`INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, op_date) VALUES
    ($1,'p1','expense',100,'mono','k','2021-05-01'), ($1,'p2','expense',200,'mono','k','2022-05-01'), ($1,'p3','expense',400,'mono','k','2023-05-01')`, [U]);
  const r = await OWN.stats(U, { from: '2021-01-01', to: '2023-12-31', type: 'expense', unit: 'year', cats: ['k'], ranges: [['2021-01-01', '2021-12-31'], ['2023-01-01', '2023-12-31']] });
  assert.equal(r.total, '500.00');
});
