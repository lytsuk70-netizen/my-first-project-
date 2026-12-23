import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupDays, totals, rowWhole } from '../../web/src/dayTotals.ts';

const r = (id: string, amount: string, localDate: string, time: string, currency = 'UAH') => ({ id, amount, currency, localDate, time });

test('22.12 Приват: the day total is the sum of all 7 rows (940 ₴), whatever their order', () => {
  const rows = [
    r('a', '65.00', '2026-12-22', '09:40'), r('t', '100.00', '2026-12-23', '09:06'),
    r('b', '186.00', '2026-12-22', '21:12'), r('c', '235.00', '2026-12-22', '18:53'), r('d', '30.00', '2026-12-22', '16:14'),
    r('e', '140.00', '2026-12-22', '16:02'), r('f', '134.00', '2026-12-22', '16:01'), r('g', '150.00', '2026-12-22', '13:16'),
  ];
  for (const order of [rows, [...rows].reverse(), [rows[0], ...rows.slice(2), rows[1]]]) {
    const days = groupDays(order);
    assert.deepEqual(days.map(([d]) => d), ['2026-12-23', '2026-12-22']);
    const y = days[1][1];
    assert.equal(y.length, 7);
    assert.equal(totals(y).UAH, 940);
    assert.deepEqual(y.map((x) => x.time), ['21:12', '18:53', '16:14', '16:02', '16:01', '13:16', '09:40']);
  }
});

test('a date with a time part still falls into its day', () => {
  const days = groupDays([r('a', '10', '2026-12-22T00:00:00Z', ''), r('b', '20', '2026-12-22', '')]);
  assert.equal(days.length, 1);
  assert.equal(totals(days[0][1]).UAH, 30);
});

test('each row is rounded like it is shown, then added; currencies never mixed', () => {
  assert.equal(rowWhole('5933.45'), 5933);
  assert.equal(rowWhole('57.60'), 58);
  assert.equal(rowWhole('1 186,50'), 1187);
  assert.equal(rowWhole('-65.00'), 65);
  assert.equal(rowWhole(''), 0);
  assert.deepEqual(totals([r('a', '57.60', 'x', ''), r('b', '0.40', 'x', ''), r('c', '100', 'x', '', 'USD')]), { UAH: 58, USD: 100 });
});
