/**
 * How often each account and category is used, so lists show the most used first.
 * Counts come from TALKO (operations of the last 90 days, also the ones the Privat bot wrote)
 * plus what was entered in the app since that count. Kept in the phone's memory.
 */
import { get, qs } from './api';

type Counts = Record<string, number>;
interface Usage { seedA: Counts; seedC: Counts; localA: Counts; localC: Counts; at: number }
const KEY = 'gok.usage';
const EMPTY: Usage = { seedA: {}, seedC: {}, localA: {}, localC: {}, at: 0 };
const REFRESH_MS = 6 * 3600 * 1000;
const DAYS = 90;

function read(): Usage { try { return { ...EMPTY, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...EMPTY }; } }
function write(u: Usage) { try { localStorage.setItem(KEY, JSON.stringify(u)); } catch { /* full */ } }
let u = read();

/** One more use of an account / category entered in the app. */
export function bump(kind: 'account' | 'category', id: string | null | undefined) {
  if (!id) return;
  const m = kind === 'account' ? u.localA : u.localC;
  m[id] = (m[id] ?? 0) + 1;
  write(u);
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Recount from TALKO, at most every 6 hours. Returns true when the counts changed. */
export async function refresh(force = false): Promise<boolean> {
  if (!force && Date.now() - u.at < REFRESH_MS) return false;
  const from = new Date(Date.now() - DAYS * 86400000);
  const [tx, tr] = await Promise.all([
    get('/talko/transactions' + qs({ from: iso(from), to: iso(new Date()), max: 5000, noOld: '1' })), // the history of «Деньги ОК» does not reorder the icons
    get('/talko/transfers').catch(() => []),
  ]);
  const a: Counts = {}; const c: Counts = {};
  for (const x of (tx?.items ?? []) as Array<{ accountId?: string; categoryId?: string | null }>) {
    if (x.accountId) a[x.accountId] = (a[x.accountId] ?? 0) + 1;
    if (x.categoryId) c[x.categoryId] = (c[x.categoryId] ?? 0) + 1;
  }
  for (const x of (Array.isArray(tr) ? tr : []) as Array<{ fromAccountId?: string; toAccountId?: string }>) {
    if (x.fromAccountId) a[x.fromAccountId] = (a[x.fromAccountId] ?? 0) + 1;
    if (x.toAccountId) a[x.toAccountId] = (a[x.toAccountId] ?? 0) + 1;
  }
  // what was entered in the app is in TALKO now, so the app's own counts start again from zero
  u = { seedA: a, seedC: c, localA: {}, localC: {}, at: Date.now() };
  write(u);
  return true;
}

const scoreA = (id: string) => (u.seedA[id] ?? 0) + (u.localA[id] ?? 0);
export const scoreC = (id: string) => (u.seedC[id] ?? 0) + (u.localC[id] ?? 0);

/** Most used accounts first; equal ones keep TALKO's order. */
export function sortAccounts<T extends { id: string }>(list: T[]): T[] {
  return list.map((x, i) => ({ x, i, s: scoreA(x.id) })).sort((p, q) => q.s - p.s || p.i - q.i).map((p) => p.x);
}

/** Most used categories first; a folder counts the uses of everything inside it. */
export function sortCategories<T extends { id: string; parentId: string | null }>(list: T[]): T[] {
  const kids = new Map<string, T[]>();
  for (const c of list) if (c.parentId) kids.set(c.parentId, [...(kids.get(c.parentId) ?? []), c]);
  const memo = new Map<string, number>();
  const total = (c: T, seen = new Set<string>()): number => {
    if (memo.has(c.id)) return memo.get(c.id)!;
    if (seen.has(c.id)) return 0;
    seen.add(c.id);
    const s = scoreC(c.id) + (kids.get(c.id) ?? []).reduce((n, k) => n + total(k, seen), 0);
    memo.set(c.id, s);
    return s;
  };
  return list.map((x, i) => ({ x, i, s: total(x) })).sort((p, q) => q.s - p.s || p.i - q.i).map((p) => p.x);
}
