/** Claude → app mailbox through a private TALKO journal note. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL_3 ?? 'postgres://finance:finance@localhost:5432/finance_test3';
process.env.APP_SECRET = 'test-secret-inbox';
const { pool } = await import('../src/db.ts');
const { migrate } = await import('../src/migrate.ts');
const TK = await import('../src/integrations/talko.ts');
const OWN = await import('../src/integrations/own.ts');
const IN = await import('../src/integrations/claudeInbox.ts');

const notes = new Map<string, any>();
const reply = (o: any) => ({ content: [{ type: 'text', text: JSON.stringify(o) }], isError: false });
TK.setTalkoFactory(async () => ({
  close: async () => {},
  callTool: async (name: string, a: any) => {
    if (name === 'talko_whoami') return reply({ companyId: 'c', companyName: 'C', baseCurrency: 'UAH', role: 'owner' });
    if (name === 'talko_journal_search') return reply({ entries: [...notes.values()].filter((n) => n.text.includes(a.query)).map((n) => ({ entryId: n.entryId, summary: '' })) });
    if (name === 'talko_journal_get_entries') return reply({ entry: notes.get(a.entryId) });
    if (name === 'talko_journal_create') { const id = 'r' + notes.size; notes.set(id, { entryId: id, text: a.text, version: 'v1' }); return reply({ entryId: id }); }
    if (name === 'talko_journal_delete') { if (!a.confirmationToken) return reply({ requiresConfirmation: true, confirmationToken: 't' }); notes.delete(a.entryId); return reply({ ok: true }); }
    return reply({});
  },
}) as any);

const U = '00000000-0000-4000-8000-00000000b22b';
before(async () => {
  await migrate();
  for (const t of ['own_tx', 'own_transfers', 'own_accounts', 'own_categories', 'own_mode']) await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [U]);
  await pool.query('DELETE FROM users WHERE id = $1', [U]);
  await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'inbox@test', 'x')", [U]);
  await TK.configureTalko(U, 'http://localhost/talko', 'key-1234567890');
  await OWN.setOwn(U, true);
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'mono','Моно','UAH')", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'z','Zeekr','expense'), ($1,'k','Комунальні','expense')", [U]);
  await pool.query("INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date) VALUES ($1,'tx_had','expense',820,'mono','k','Газ','2026-12-14')", [U]);
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'tr','Транспорт','expense')", [U]);
  await pool.query("INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, description, op_date) VALUES ($1,'tx_p1','expense',15,'mono','k','LUTSK PARKING (14:46)','2026-12-15'), ($1,'tx_p2','expense',20,'mono','k','LUTSK PARKING (09:00)','2026-12-10')", [U]);
  await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at, type, amount, currency, merchant, account_id, category_id, status, talko_id) VALUES
    ($1,'c',1,'x','2026-12-15T12:46:00Z','expense',15.00,'UAH','LUTSK PARKING','mono','k','saved','tx_p1'),
    ($1,'c',2,'x','2026-12-10T07:00:00Z','expense',20.00,'UAH','LUTSK PARKING','mono','k','saved','tx_p2')`, [U]);
});
after(async () => { await pool.query('DELETE FROM users WHERE id = $1', [U]); await pool.end(); });

test('a note becomes app entries once; an existing one is not doubled', async () => {
  const items = [
    { type: 'expense', amount: '727', account: 'Моно', category: 'zeekr', description: 'Зарядка (19:07)', date: '2026-12-14' },
    { type: 'expense', amount: '820', account: 'Моно', category: 'Комунальні', description: 'Газ (19:05)', date: '2026-12-14' },
    { type: 'expense', amount: '5', account: 'Нема', category: 'Zeekr', date: '2026-12-14' },
  ];
  notes.set('n1', { entryId: 'n1', text: 'GOK-INBOX ' + JSON.stringify({ items }), version: 'v1' });
  await IN.poll(U);
  const { rows } = await pool.query("SELECT amount::int AS a, source FROM own_tx WHERE user_id = $1 AND source = 'claude'", [U]);
  assert.deepEqual(rows, [{ a: 727, source: 'claude' }]);
  assert.ok(!notes.has('n1'));
  const res = [...notes.values()].find((n) => n.text.startsWith('GOK-RESULT n1'));
  assert.match(res.text, /1\. записано/);
  assert.match(res.text, /2\. ПОМИЛКА: схоже, вже є/);
  assert.match(res.text, /3\. ПОМИЛКА: рахунок «Нема» не знайдений/);
  // the same note again (a lost delete) writes nothing new
  notes.set('n1', { entryId: 'n1', text: 'GOK-INBOX ' + JSON.stringify({ items }), version: 'v1' });
  await IN.poll(U);
  const again = await pool.query("SELECT count(*)::int AS n FROM own_tx WHERE user_id = $1 AND source = 'claude'", [U]);
  assert.equal(again.rows[0].n, 1);
});

test('«запам\'ятай»: the payee of a bank payment gets the comment and category, recorded ones too', async () => {
  notes.set('n2', { entryId: 'n2', text: 'GOK-INBOX ' + JSON.stringify({ items: [{ type: 'rule', account: 'Моно', amount: '15', date: '2026-12-15', note: 'Парковка', category: 'Транспорт' }] }), version: 'v1' });
  await IN.poll(U);
  const res = [...notes.values()].find((n) => n.text.startsWith('GOK-RESULT n2'));
  assert.match(res.text, /правило: отримувач «LUTSK PARKING» → «Парковка» · Транспорт; змінено записів: 2/);
  const { rows } = await pool.query("SELECT description, category_id FROM own_tx WHERE user_id = $1 AND id LIKE 'tx_p%' ORDER BY id", [U]);
  assert.deepEqual(rows, [{ description: 'Парковка', category_id: 'tr' }, { description: 'Парковка', category_id: 'tr' }]);
  const n = await pool.query("SELECT note FROM payee_notes WHERE user_id = $1", [U]);
  assert.equal(n.rows[0].note, 'Парковка');
});

test('a transfer between own accounts is recorded once, never as an expense', async () => {
  await pool.query("INSERT INTO own_accounts (user_id, id, name, currency) VALUES ($1,'kredo','Кредо','UAH')", [U]);
  const items = [{ type: 'transfer', from: 'Моно', to: 'Кредо', amount: '18932', date: '2026-12-16' }];
  notes.set('t1', { entryId: 't1', text: 'GOK-INBOX ' + JSON.stringify({ items }), version: 'v1' });
  await IN.poll(U);
  notes.set('t2', { entryId: 't2', text: 'GOK-INBOX ' + JSON.stringify({ items }), version: 'v1' });
  await IN.poll(U);
  const { rows } = await pool.query("SELECT from_account_id AS f, to_account_id AS t, amount::int AS a FROM own_transfers WHERE user_id = $1", [U]);
  assert.deepEqual(rows, [{ f: 'mono', t: 'kredo', a: 18932 }]);
  assert.match([...notes.values()].find((n) => n.text.startsWith('GOK-RESULT t1')).text, /записано переказ: Моно → Кредо/);
  assert.match([...notes.values()].find((n) => n.text.startsWith('GOK-RESULT t2')).text, /ПОМИЛКА: схоже, переказ/);
});

test('edit: one recorded operation gets another category', async () => {
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'kran','Кран-1 УБПР','expense')", [U]);
  notes.set('e1', { entryId: 'e1', text: 'GOK-INBOX ' + JSON.stringify({ items: [{ type: 'edit', account: 'Моно', amount: '15', date: '2026-12-15', match: 'парковка', category: 'Кран-1 УБПР' }] }), version: 'v1' });
  await IN.poll(U);
  assert.equal((await pool.query("SELECT category_id FROM own_tx WHERE user_id = $1 AND id = 'tx_p1'", [U])).rows[0].category_id, 'kran');
  assert.equal((await pool.query("SELECT category_id FROM bank_inbox WHERE user_id = $1 AND talko_id = 'tx_p1'", [U])).rows[0].category_id, 'kran');
});

test('audit: read-only report of one account (exact balance, bank notices, entries)', async () => {
  notes.set('a1', { entryId: 'a1', text: 'GOK-INBOX ' + JSON.stringify({ items: [{ type: 'audit', account: 'Моно', from: '2026-12-01' }] }), version: 'v1' });
  await IN.poll(U);
  const r = [...notes.values()].find((n) => n.text.startsWith('GOK-RESULT a1')).text;
  assert.match(r, /РАХУНОК Моно: застосунок показує .*, точно -?\d/);
  assert.match(r, /ЗАСТОСУНОК/); assert.match(r, /ПЕРЕКАЗИ:\n16\.12 · з рахунку · 18932/);
});

test('talkocats: lists TALKO built-in categories with their use; deletes only when none is used', async () => {
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'exp_opex','Операційні витрати (OPEX)','expense'),($1,'exp_opex_rent','Оренда','expense')", [U]);
  await pool.query("UPDATE own_categories SET parent_id = 'exp_opex' WHERE user_id = $1 AND id = 'exp_opex_rent'", [U]);
  notes.set('c1', { entryId: 'c1', text: 'GOK-INBOX ' + JSON.stringify({ items: [{ type: 'talkocats' }] }), version: 'v1' });
  await IN.poll(U);
  assert.match([...notes.values()].find((n) => n.text.startsWith('GOK-RESULT c1')).text, /TALKO-статей у застосунку: 2, з операціями: 0/);
  notes.set('c2', { entryId: 'c2', text: 'GOK-INBOX ' + JSON.stringify({ items: [{ type: 'talkocats', apply: true }] }), version: 'v1' });
  await IN.poll(U);
  assert.match([...notes.values()].find((n) => n.text.startsWith('GOK-RESULT c2')).text, /видалено статей TALKO: 2/);
});

test('history by a folder (Дім) shows the operations of the categories inside it', async () => {
  await pool.query("INSERT INTO own_categories (user_id, id, name, type) VALUES ($1,'dim','Дім','expense'),($1,'kom','Комунальні','expense')", [U]);
  await pool.query("UPDATE own_categories SET parent_id = 'dim' WHERE user_id = $1 AND id = 'kom'", [U]);
  await pool.query("INSERT INTO own_tx (user_id, id, type, amount, account_id, category_id, op_date) VALUES ($1,'k1','expense',300,'mono','kom','2026-12-10')", [U]);
  const r = await OWN.transactions(U, { categoryId: 'dim', from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(r.items.map((x: any) => x.id), ['k1']);
});
