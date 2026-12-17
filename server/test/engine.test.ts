import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, formatMinor, convertMinor, impliedRate, parseRate, Decimal } from '../src/engine/money.ts';
import { RateBook } from '../src/engine/rates.ts';

test('parseAmount handles separators and rejects extra precision', () => {
  assert.equal(parseAmount('1 250,50', 2), 125050n);
  assert.equal(parseAmount('0.1', 2) + parseAmount('0.2', 2), 30n);
  assert.throws(() => parseAmount('1.234', 2));
  assert.throws(() => parseAmount('0', 2));
  assert.throws(() => parseAmount('-5', 2));
  assert.equal(parseAmount('-5', 2, { allowNegative: true }), -500n);
  assert.equal(parseAmount('1500', 0), 1500n);
  assert.throws(() => parseAmount('abc', 2));
});

test('formatMinor', () => {
  assert.equal(formatMinor(125050n, 2), '1250.50');
  assert.equal(formatMinor(-5n, 2), '-0.05');
  assert.equal(formatMinor(1500n, 0), '1500');
});

test('USD -> UAH at 41.50: $1,000 = 41,500 UAH', () => {
  const r = convertMinor(100000n, { currency: 'USD', decimals: 2 }, { currency: 'UAH', decimals: 2 }, { base: 'USD', quote: 'UAH', rate: parseRate('41.50') });
  assert.equal(r, 4150000n);
});

test('UAH -> USD with USD/UAH rate divides and rounds half up', () => {
  const r = convertMinor(4150000n, { currency: 'UAH', decimals: 2 }, { currency: 'USD', decimals: 2 }, { base: 'USD', quote: 'UAH', rate: parseRate('41.50') });
  assert.equal(r, 100000n);
  const r2 = convertMinor(100n, { currency: 'UAH', decimals: 2 }, { currency: 'USD', decimals: 2 }, { base: 'USD', quote: 'UAH', rate: parseRate('41.50') });
  assert.equal(r2, 2n); // 1 UAH = 0.0240963.. USD -> 0.02
});

test('implied rate from confirmed amounts', () => {
  const rate = impliedRate({ minor: 4500000n, currency: 'UAH', decimals: 2 }, { minor: 100000n, currency: 'EUR', decimals: 2 }, 'EUR');
  assert.equal(rate.toString(), '45');
});

test('RateBook picks latest rate on/before date, inverse and cross rates', () => {
  const book = new RateBook([
    { rate_date: '2026-01-01', base: 'USD', quote: 'UAH', rate: '40', source: 'manual' },
    { rate_date: '2026-02-01', base: 'USD', quote: 'UAH', rate: '41.5', source: 'manual' },
    { rate_date: '2026-02-01', base: 'EUR', quote: 'UAH', rate: '45', source: 'manual' },
  ]);
  assert.equal(book.find('USD', 'UAH', '2026-01-15')!.rate.toString(), '40');
  assert.equal(book.find('USD', 'UAH', '2026-03-01')!.rate.toString(), '41.5');
  const early = book.find('USD', 'UAH', '2025-12-01')!;
  assert.equal(early.approximate, true);
  assert.equal(book.find('UAH', 'USD', '2026-02-01')!.rate.mul(41.5).toDecimalPlaces(10).toString(), '1');
  const cross = book.find('EUR', 'USD', '2026-02-02')!;
  assert.equal(cross.via, 'UAH');
  assert.equal(cross.rate.toDecimalPlaces(6).toString(), new Decimal(45).div(41.5).toDecimalPlaces(6).toString());
  assert.equal(book.find('PLN', 'UAH', '2026-02-02'), null);
});

test('voice: category names with digits do not eat the sum (Г-4/1 500 → 500 on Г-4/1)', async () => {
  const { interpret } = await import('../src/engine/commands.ts');
  const accs = [{ id: 'm', name: 'Моно', currency: 'UAH' }];
  const cats = [{ id: 'g', name: 'Г-4/1', type: 'expense' as const }, { id: 'kr', name: 'Кран-1 УБПР', type: 'expense' as const }];
  for (const [t, a, c] of [['Г-4/1 500 гривень з моно', '500', 'g'], ['г41 1500 моно', '1500', 'g'], ['кран 1 250 моно', '250', 'kr']]) {
    const r: any = interpret(t, accs, cats, { lang: 'uk', defaultType: 'expense' });
    assert.equal(r.draft.amount, a, t); assert.equal(r.draft.categoryId, c, t);
  }
});

test('voice: «4 дроб 1» without the letter, «mon Bank», «стаття» left out of the comment', async () => {
  const { interpret } = await import('../src/engine/commands.ts');
  const accs = [{ id: 'm', name: 'Моно', currency: 'UAH' }];
  const cats = [{ id: 'g', name: 'Г-4/1', type: 'expense' as const }];
  for (const t of ['300₴ mon Bank Стаття 4 дроб 1 Доставка матеріалу', 'Г 4 дробь 1 300 гривень моно']) {
    const r: any = interpret(t, accs, cats, { lang: 'uk', defaultType: 'expense' });
    assert.equal(r.draft.amount, '300', t); assert.equal(r.draft.categoryId, 'g', t); assert.equal(r.draft.accountId, 'm', t);
  }
  const r: any = interpret('300₴ mon Bank Стаття 4 дроб 1 Доставка матеріалу', accs, cats, { lang: 'uk', defaultType: 'expense' });
  assert.equal(r.draft.comment, 'Доставка матеріалу');
});

test('voice learns from corrections: removed words become the chosen category/account; comment words need two times', async () => {
  const { interpretLearned, learn } = await import('../src/engine/voiceLearn.ts');
  const accs = [{ id: 'm', name: 'Моно', currency: 'UAH' }, { id: 'p', name: 'Приват', currency: 'UAH' }, { id: 'k', name: 'Кредо', currency: 'UAH' }];
  const cats = [{ id: 'g', name: 'Г-4/1', type: 'expense' as const }, { id: 'pv3', name: 'ПВ-3', type: 'expense' as const }, { id: 'h', name: 'Харчі', type: 'expense' as const }];
  const o = { lang: 'uk' as const, defaultType: 'expense' as const };
  const run = (p: string, L: any) => (interpretLearned(p, accs, cats, L, o) as any).draft;
  let L: any = {};
  let d = run('гараж 300 моно доставка', L);
  assert.equal(d.categoryId, null);
  L = learn(L, { phrase: 'гараж 300 моно доставка', parsed: d, final: { accountId: 'm', categoryId: 'g', comment: 'Доставка' } }, accs, cats, o);
  assert.deepEqual(Object.keys(L), ['cat:гараж']); // «моно», «300», «доставка» are not learned
  d = run('гараж 450 приват цемент', L);
  assert.equal(d.categoryId, 'g'); assert.equal(d.accountId, 'p'); assert.equal(d.amount, '450'); assert.equal(d.comment.toLowerCase(), 'цемент');
  // account words
  d = run('150 картка харчі', L);
  L = learn(L, { phrase: '150 картка харчі', parsed: d, final: { accountId: 'p', categoryId: 'h', comment: '' } }, accs, cats, o);
  assert.equal(run('90 картка харчі', L).accountId, 'p');
  // a word kept in the comment: only after the same choice twice
  for (const [p, a] of [['бетономішалка 500 кредо', '500'], ['бетономішалка 200 кредо', '200']]) {
    assert.equal(run(p, L).categoryId, null, p);
    L = learn(L, { phrase: p, parsed: { ...run(p, L), amount: a }, final: { accountId: 'k', categoryId: 'pv3', comment: 'Бетономішалка' } }, accs, cats, o);
  }
  assert.equal(run('бетономішалка 700 кредо', L).categoryId, 'pv3');
  // corrected again: the new choice wins
  d = run('гараж 100 моно', L);
  L = learn(L, { phrase: 'гараж 100 моно', parsed: d, final: { accountId: 'm', categoryId: 'pv3', comment: '' } }, accs, cats, o);
  assert.equal(run('гараж 120 моно', L).categoryId, 'pv3');
});
