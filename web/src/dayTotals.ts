/**
 * Day groups and totals for every list in the app (23.12 Юрій: «це по суті простий калькулятор» — no arithmetic errors).
 * A day's total is the sum of exactly the rows shown under it: each row in whole units (rounded like the row itself), then added.
 */
import { wholeUnits } from './money';

export interface DayRow { id: string; amount: string | number; currency: string; localDate: string; occurredAt?: string; time?: string | null }

/** «186.00», «1 186,50», «-65» → whole units of the absolute value, exactly as the row shows it. */
export function rowWhole(a: string | number | null | undefined): number {
  const n = Number(String(a ?? '').replace(/[\s\u00a0]/g, '').replace(',', '.').replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? wholeUnits(Math.abs(n)) : 0;
}

/** Sum per currency of the rows given (never mixes currencies). */
export function totals(rows: DayRow[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const x of rows) { const c = x.currency || 'UAH'; m[c] = (m[c] ?? 0) + rowWhole(x.amount); }
  return m;
}

/** One group per calendar day (YYYY-MM-DD), newest day first, rows inside newest first — whatever order they came in. */
export function groupDays<T extends DayRow>(rows: T[]): Array<[string, T[]]> {
  const byDay = new Map<string, T[]>();
  for (const r of rows) { const k = String(r.localDate ?? '').slice(0, 10); const l = byDay.get(k); if (l) l.push(r); else byDay.set(k, [r]); }
  const key = (r: T) => `${String(r.localDate ?? '').slice(0, 10)} ${r.time ?? ''} ${r.occurredAt ?? ''}`;
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([d, l]) => [d, [...l].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0))] as [string, T[]]);
}
