/**
 * TALKO mode: the phone app is a front end for TALKO CRM finance. Every number is read from
 * TALKO and every new operation is written to TALKO (with TALKO's own confirmation step).
 */
import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, del, get, post, put, qs } from '../api';
import { Bars, Donut } from '../components/Charts';
import { PieChart, PIE_COLORS, TimeChart, type TimePoint } from '../components/StatsCharts';
import { ErrorBox, Field, Icons, Sheet, fmtDay } from '../components/ui';
import { useT } from '../i18n';
import { money, normalizeAmountInput, todayISO, wholeUnits } from '../money';
import { groupDays, rowWhole, totals } from '../dayTotals';
import * as FQ from '../fileQueue';
import * as SY from '../talkoSync';
import * as US from '../usage';
import * as SND from '../sounds';
import { CatIcon, viewBoxOf, loadPhotoWork, autoBackground, eraseAt, undoPhoto, photoPreview, photoIcon, type PhotoWork, getLook, setLook, renameLook, lookColor, PALETTE as CAT_PALETTE } from '../catIcons';
import { loadPhoto, detectCorners, cropToPage, pagesToPdf, bytesToBase64, type ScanPage, type Pt } from '../scan';
import type { Op } from '../talkoSync';
// the same voice parser as the server, run on the phone: no waiting for the server or TALKO
import { interpretLearned, learnedWords } from '../../../server/src/engine/voiceLearn';
import * as VM from '../voiceMemory';
import type { Draft } from '../../../server/src/engine/parser';

interface TAccount { id: string; name: string; type: string; currency: string; balance: string; archived?: boolean }
interface TCategory { id: string; name: string; type: 'income' | 'expense'; parentId: string | null; archived?: boolean }
interface TTx { id: string; type: 'income' | 'expense'; amount: string; currency: string; accountId: string; categoryId?: string | null; categoryName: string | null; projectId?: string | null; comment: string; counterparty: string; occurredAt: string; localDate: string; time?: string | null; files?: number }
type Tab = 'expense' | 'income' | 'accounts' | 'feed' | 'menu';

interface Ctx {
  /** the earliest operation in the books: how far back the history's years go */
  firstDay?: string | null;
  accounts: TAccount[]; /** the archived ones too: names in the history, filters */ allAccounts: TAccount[]; totals: Record<string, string>; totalBase: string | null; baseCurrency: string;
  categories: TCategory[]; projects: Array<{ id: string; name: string }>;
  version: number; changed: () => Promise<void>; changedAll: () => Promise<void>; error: string | null;
  outbox: Op[]; syncErr: string | null; enqueue: (op: Op) => void;
  toast: (m: string, err?: boolean) => void;
  /** payments the Privat bot recorded in the app that are not in the TALKO archive yet */
  bankLocal: TTx[];
  /** bot changes (comment, category) made in the app that the archive has not got yet, by TALKO id */
  bankOver: Record<string, { categoryId: string; comment: string }>;
}
const TC = createContext<Ctx>(null as unknown as Ctx);
const useTalko = () => useContext(TC);

const PALETTE = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#0ca30c', '#9085e9', '#e66767'];

/** Balance change a queued (not yet synced) operation makes. */
function opDeltas(op: Op): Array<[string, number]> {
  if (op.kind === 'add') return [[op.item.accountId, (op.item.type === 'expense' ? -1 : 1) * Number(op.item.amount)]];
  if (op.kind === 'delete') return [[op.item.accountId, (op.item.type === 'expense' ? 1 : -1) * Number(op.item.amount)]];
  if (op.kind === 'transfer') return [[op.body.fromAccountId, -Number(op.body.amount)], [op.body.toAccountId, Number(op.body.amountTo ?? op.body.amount)]];
  if (op.kind === 'edit' && op.body.amount && op.prev) return [[op.prev.accountId, (op.prev.type === 'expense' ? -1 : 1) * (Number(op.body.amount) - Number(op.prev.amount))]];
  return [];
}
function applyDeltas(accounts: TAccount[], deltas: Array<[string, number]>) {
  if (!deltas.length) return accounts;
  const m = new Map<string, number>();
  for (const [id, d] of deltas) m.set(id, (m.get(id) ?? 0) + d);
  return accounts.map((a) => m.has(a.id) ? { ...a, balance: (Math.round((Number(a.balance) + m.get(a.id)!) * 100) / 100).toFixed(2) } : a);
}
/** Puts the list in the given id order; anything new goes to the end in its own order. */
function byOrder<T extends { id: string }>(list: T[], ids: string[]): T[] {
  const pos = new Map(ids.map((id, i) => [id, i]));
  return list.map((x, i) => ({ x, k: pos.get(x.id) ?? ids.length + i })).sort((p, q) => p.k - q.k).map((p) => p.x);
}
/** Counts what an operation uses, for the «most used first» order. */
function countUse(op: Op) {
  if (op.kind === 'add') { US.bump('account', op.body.accountId); US.bump('category', op.body.categoryId); }
  if (op.kind === 'transfer') { US.bump('account', op.body.fromAccountId); US.bump('account', op.body.toAccountId); }
  if (op.kind === 'edit' && op.body.categoryId) US.bump('category', op.body.categoryId);
}
/** New folders/categories and moves waiting in the queue are shown at once. */
function applyCatOps(cats: TCategory[], ops: Op[]): TCategory[] {
  let out = cats;
  for (const op of ops) {
    if (op.kind === 'category' && !out.some((c) => c.id === op.tmpCatId || c.id === SY.realIdOf(op.tmpCatId)))
      out = [...out, { id: op.tmpCatId, name: op.body.name, type: op.body.type, parentId: op.body.parentId }];
    if (op.kind === 'catdel') out = out.filter((c) => c.id !== op.catId && c.id !== SY.realIdOf(op.catId));
    if (op.kind === 'catmove') out = out.map((c) => (c.id === op.catId || c.id === SY.realIdOf(op.catId) ? { ...c, ...(op.parentId !== undefined ? { parentId: op.parentId } : {}), ...(op.name ? { name: op.name } : {}), ...(op.archived !== undefined ? { archived: op.archived } : {}) } : c));
  }
  return out;
}
type BaseData = Omit<Ctx, 'allAccounts' | 'version' | 'changed' | 'changedAll' | 'toast' | 'error' | 'outbox' | 'syncErr' | 'enqueue' | 'bankLocal' | 'bankOver'>;
const EMPTY: BaseData = { accounts: [], totals: {}, totalBase: null, baseCurrency: 'UAH', categories: [], projects: [] };
/** State that survives a reload (pull to refresh keeps the user on the same page); forgotten when the app is closed. */
function useSticky<T>(key: string, init: T): [T, (v: T | ((p: T) => T)) => void] {
  const [v, setV] = useState<T>(() => { try { const x = sessionStorage.getItem('gok.page.' + key); return x === null ? init : JSON.parse(x); } catch { return init; } });
  const set = useCallback((n: T | ((p: T) => T)) => setV((p) => { const r = typeof n === 'function' ? (n as (p: T) => T)(p) : n; try { sessionStorage.setItem('gok.page.' + key, JSON.stringify(r)); } catch { /* ignore */ } return r; }), [key]);
  return [v, set];
}
const readCache = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const writeCache = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } };

export function TalkoShell() {
  const { t } = useT();
  const [tab, setTab] = useSticky<Tab>('tab', 'expense');
  const [seen, setSeen] = useState<Set<Tab>>(() => new Set([tab]));
  useEffect(() => { setSeen((x) => x.has(tab) ? x : new Set([...x, tab])); }, [tab]);
  useEffect(() => { (window as unknown as { __gokTab?: string }).__gokTab = tab; }, [tab]); // snapshot.ts saves only «Витрати»
  // the last known TALKO data is shown at once from the phone's memory, then refreshed in the background
  const [data, setDataRaw] = useState<BaseData>(() => readCache('gok.base', EMPTY));
  const setData = useCallback((f: (d: BaseData) => BaseData) => setDataRaw((d) => { const n = f(d); writeCache('gok.base', n); return n; }), []);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [outbox, setOutbox] = useState<Op[]>(SY.ops());
  const [syncErr, setSyncErr] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<{ m: string; err?: boolean } | null>(null);
  const timer = useRef<number>();
  const refreshTimer = useRef<number>();
  const toast = useCallback((m: string, err?: boolean) => { setToastMsg({ m, err }); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setToastMsg(null), err ? 5000 : 2200); }, []);
  const load = useCallback(async () => {
    try {
      const [a, c, p] = await Promise.all([get('/talko/accounts'), get('/talko/categories'), get('/talko/projects')]);
      // TALKO's balances hold every change already sent; queued ones are laid on top (pendingDeltas).
      // Only while a change is on its way is the moment unclear — then the old balances stay (10.12: a waiting
      // transfer used to freeze balances and lists for hours, so entries made by the bot did not show up)
      if (SY.sending()) setData((d) => ({ ...d, categories: c, projects: p }));
      else setData(() => ({ accounts: a.accounts, totals: a.totalsByCurrency, totalBase: a.totalBase, baseCurrency: a.baseCurrency, firstDay: a.firstDay ?? null, categories: c, projects: p }));
      setError(null);
    } catch (e: any) { if (!readCache<BaseData>('gok.base', EMPTY).accounts.length) setError(e.message); }
  }, [setData]);
  const loadAccounts = useCallback(async () => {
    try {
      const a = await get('/talko/accounts');
      if (SY.sending()) return;
      setData((d) => ({ ...d, accounts: a.accounts, totals: a.totalsByCurrency, totalBase: a.totalBase, baseCurrency: a.baseCurrency })); setError(null);
    } catch { /* keep the cached balances */ }
  }, [setData]);
  useEffect(() => { load(); }, [load]);
  // most used accounts and categories go first; the order is taken when the app opens and on each tab switch,
  // so tiles do not jump under the finger while entering several expenses in a row
  const [usageVer, setUsageVer] = useState(0);
  useEffect(() => { VM.syncFromServer(); }, []);
  useEffect(() => { US.refresh().then((ch) => ch && setUsageVer((v) => v + 1)).catch(() => { /* offline: keep the last counts */ }); }, []);
  const accKey = data.accounts.map((a) => a.id).join(',');
  const catKey = data.categories.map((c) => c.id + ':' + (c.parentId ?? '')).join(',');
  const order = useMemo(() => ({ a: US.sortAccounts(data.accounts).map((a) => a.id), c: US.sortCategories(data.categories).map((c) => c.id) }),
    [usageVer, accKey, catKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // the icon library of the «Статті» screen is fetched once in the background, so it opens offline too
  useEffect(() => { const t = window.setTimeout(() => { if (navigator.onLine) import('../iconLib').catch(() => {}); }, 15000); return () => window.clearTimeout(t); }, []);
  useEffect(() => SY.subscribe((e) => {
    setOutbox([...SY.ops()]); setSyncErr(SY.syncError());
    if (e.type === 'done') {
      // the change is in TALKO now: keep it in the shown balances until the next refresh brings TALKO's numbers
      setData((d) => ({ ...d, accounts: applyDeltas(d.accounts, opDeltas(e.op)) }));
    }
    if (e.type === 'done' && e.op.kind === 'category' && e.realId) {
      if (folderIds([]).has((e.op as any).tmpCatId)) rememberFolder(e.realId);
      // put the real id in place of the temporary one so nothing jumps
      setData((d) => ({ ...d, categories: d.categories.some((c) => c.id === e.realId) ? d.categories : [...d.categories, { id: e.realId!, name: (e.op as any).body.name, type: (e.op as any).body.type, parentId: (e.op as any).body.parentId ? SY.realIdOf((e.op as any).body.parentId) : null }] }));
    }
    if (e.type === 'done' && e.op.kind === 'catmove') { const o = e.op; setData((d) => ({ ...d, categories: d.categories.map((c) => (c.id === SY.realIdOf(o.catId) ? { ...c, ...(o.parentId !== undefined ? { parentId: o.parentId ? SY.realIdOf(o.parentId) : null } : {}), ...(o.name ? { name: o.name } : {}), ...(o.archived !== undefined ? { archived: o.archived } : {}) } : c)) })); }
    if (e.type === 'done' && e.op.kind === 'catdel') { const o = e.op; setData((d) => ({ ...d, categories: d.categories.filter((c) => c.id !== SY.realIdOf(o.catId)) })); }
    if (e.type === 'failed') toast('Не вдалося зберегти: ' + e.message + ' — запис є на телефоні, повторю пізніше', true);
    if (e.type !== 'change' && !SY.busy()) {
      window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => { setVersion((v) => v + 1); loadAccounts(); }, 1500);
    }
  }), [setData, loadAccounts, toast]);
  // payments the bot recorded: in the app at once, even before (or without) the TALKO archive
  const [bankRaw, setBankRaw] = useState<any[]>(() => readCache<any[]>('gok.banklocal', []));
  const loadBank = useCallback(() => get('/bank-inbox').then((r: any[]) => {
    const l = (r ?? []).filter((x) => x.status === 'saved' && (!x.talkoId || x.archiveDirty) && x.accountId && x.categoryId);
    setBankRaw(l); writeCache('gok.banklocal', l);
  }).catch(() => { /* offline: keep the last list */ }), []);
  // entries made elsewhere (the Privat bot, another device) show up by themselves: every 30 s while the app is open and on return to it
  useEffect(() => {
    loadBank();
    const tick = () => { if (document.visibilityState === 'visible' && navigator.onLine) { setVersion((v) => v + 1); loadAccounts().then(loadBank); } };
    const t = window.setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, [loadAccounts, loadBank]);
  // 26.12 audit: worked out only when the bot's list changes, not on every tab tap
  const bankOver: Ctx['bankOver'] = useMemo(() => Object.fromEntries(bankRaw.filter((x) => x.talkoId).map((x) => [String(x.talkoId),
    { categoryId: x.categoryId, comment: (x.fixedNote ? x.fixedNote : /^(SurfCafe|МИЙ САМ|PLAY ресторан|Аналіз — OXFMED|Nebesnii Migdal Ozerna|Небесний мигдаль)$/.test(x.merchant ?? '') ? x.merchant : x.note ? `${x.note}${x.merchant ? ' — ' + x.merchant : ''}` : (x.merchant ?? '')) }])), [bankRaw]);
  const bankLocal: TTx[] = useMemo(() => bankRaw.filter((x) => !x.talkoId).map((x) => {
    const at = new Date(x.occurredAt);
    return { id: 'bank-' + x.id, type: x.type, amount: String(x.amount).replace(/\s/g, '').replace(',', '.'), currency: x.currency || 'UAH', accountId: x.accountId,
      categoryId: x.categoryId, categoryName: data.categories.find((c) => c.id === x.categoryId)?.name ?? null,
      comment: (x.fixedNote ? x.fixedNote : /^(SurfCafe|МИЙ САМ|PLAY ресторан|Аналіз — OXFMED|Nebesnii Migdal Ozerna|Небесний мигдаль)$/.test(x.merchant ?? '') ? x.merchant : x.note ? `${x.note}${x.merchant ? ' — ' + x.merchant : ''}` : (x.merchant ?? '')), counterparty: '', occurredAt: x.occurredAt,
      localDate: at.toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }), time: at.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }) };
  }), [bankRaw]); // eslint-disable-line react-hooks/exhaustive-deps
  // 21.12 Юрій: pull to refresh reloads the data in place — no page reload, no black screen
  useEffect(() => {
    (window as any).__gokRefresh = async () => { SY.kick(); await load().catch(() => {}); setVersion((v) => v + 1); };
    return () => { delete (window as any).__gokRefresh; };
  }); // eslint-disable-line react-hooks/exhaustive-deps
  // 26.12 audit: a tab tap used to re-draw every open screen (all lists); now screens re-draw only when their data changes
  const orderKey = order.a.join(',') + '|' + order.c.join(',');
  const ctx: Ctx = useMemo(() => {
  const pendingDeltas = [...outbox.flatMap(opDeltas), ...bankLocal.map((x): [string, number] => [x.accountId, (x.type === 'expense' ? -1 : 1) * Number(x.amount)])];
  const allAccounts = byOrder(applyDeltas(data.accounts, pendingDeltas), order.a);
  return {
    ...data, accounts: allAccounts.filter((a) => !a.archived), allAccounts, categories: byOrder(applyCatOps(data.categories, outbox), order.c), version, error, outbox, syncErr,
    enqueue: (op) => { countUse(op); SY.enqueue(op); },
    // after a write only balances and lists change; categories/projects are reloaded only when they were edited
    changed: async () => { setVersion((v) => v + 1); await loadAccounts(); },
    changedAll: async () => { await load(); setVersion((v) => v + 1); },
    toast, bankLocal, bankOver,
  };
  }, [data, outbox, bankLocal, bankOver, version, error, syncErr, orderKey, toast, load, loadAccounts]); // eslint-disable-line react-hooks/exhaustive-deps
  const screens = useMemo(() => ({ expense: <TEntry type="expense" />, income: <TEntry type="income" />, accounts: <TAccounts />, feed: <TFeed /> }), []);
  const nav: Array<[Tab, string, JSX.Element, string]> = [
    ['expense', t.expenses, Icons.minus, 'expense'], ['income', t.income, Icons.plus, 'income'], ['accounts', t.accounts, Icons.wallet, ''],
    ['feed', t.feed, Icons.list, ''], ['menu', t.menu, Icons.menu, ''],
  ];
  return (
    <TC.Provider value={ctx}>
      <main className="app">
        {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}
        {/* screens once opened stay ready in memory, so going back to them is instant (14.12); hidden ones just wait */}
        {seen.has('expense') && <div style={{ display: tab === 'expense' ? undefined : 'none' }}>{screens.expense}</div>}
        {seen.has('income') && <div style={{ display: tab === 'income' ? undefined : 'none' }}>{screens.income}</div>}
        {seen.has('accounts') && <div style={{ display: tab === 'accounts' ? undefined : 'none' }}>{screens.accounts}</div>}
        {seen.has('feed') && <div style={{ display: tab === 'feed' ? undefined : 'none' }}>{screens.feed}</div>}
        {tab === 'menu' && <TMenu />}
      </main>
      <nav className="nav">
        {nav.map(([key, label, icon, cls]) => (
          <button key={key} className={(tab === key ? 'active ' : '') + cls} onClick={() => { setTab(key); setUsageVer((v) => v + 1); }}>{icon}<span>{label}</span></button>
        ))}
      </nav>
      {toastMsg && <div className={'toast' + (toastMsg.err ? ' err' : '')} role="status">{toastMsg.m}</div>}
    </TC.Provider>
  );
}

/** Loads data; with a cache key the last result is shown at once (from the phone) and refreshed in the background. */
function useAsyncT<T>(fn: () => Promise<T>, deps: unknown[], cacheKey?: string) {
  const [state, set] = useState<{ data: T | null; error: string | null; loading: boolean }>(() => ({ data: cacheKey ? readCache<T | null>(cacheKey, null) : null, error: null, loading: true }));
  useEffect(() => {
    let alive = true;
    set((s) => ({ ...s, data: s.data ?? (cacheKey ? readCache<T | null>(cacheKey, null) : null), loading: true }));
    fn().then((d) => { if (!alive) return; set({ data: d, error: null, loading: false }); if (cacheKey) writeCache(cacheKey, d); })
      .catch((e) => alive && set((s) => ({ data: s.data, error: s.data ? null : e.message, loading: false })));
    return () => { alive = false; };
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}

// ---------- create operation (with TALKO confirmation) ----------

function TxSheet({ type, amount, accountId, categoryId, comment, onClose, title }: { type: 'income' | 'expense'; amount: string; accountId: string; categoryId: string; comment?: string; title?: string; onClose: () => void }) {
  const { t } = useT();
  const { accounts, categories, projects, toast, enqueue } = useTalko();
  const [f, setF] = useState({ type, amount, accountId, categoryId, projectId: '', description: comment ?? '', counterparty: '', date: todayISO() });
  const [pending, setPending] = useState<{ token: string; preview: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cats = categories.filter((c) => c.type === f.type && shownCat(c));
  // personal categories (and ПВ) first, like the entry screen; «Усі статті» shows the business ones too
  const [allCats, setAllCats] = useState(false);
  const [openFolder, setOpenFolder] = useState<string | null>(null);
  const mine = mainCategories(categories, f.type).filter(shownCat);
  const mineIds = new Set(mine.map((c) => c.id));
  const ordered = allCats
    ? cats.filter((c) => !c.parentId || !cats.some((p) => p.id === c.parentId)).flatMap((p) => [p, ...cats.filter((c) => c.parentId === p.id)])
    : [...mine, ...cats.filter((c) => c.parentId && mineIds.has(c.parentId) && !mineIds.has(c.id)), ...cats.filter((c) => c.id === f.categoryId && !mineIds.has(c.id) && !(c.parentId && mineIds.has(c.parentId)))];
  const amountOk = /^\d+([.,]\d{1,2})?$/.test(f.amount.trim()) && Number(normalizeAmountInput(f.amount)) > 0;
  const valid = amountOk && f.accountId && f.categoryId;
  // the button says exactly what is still missing (17.12: an empty sum showed «Оберіть рахунок і статтю»)
  const missing = !amountOk ? (f.amount.trim() ? 'Перевірте суму' : 'Введіть суму') : !f.accountId ? 'Оберіть рахунок' : 'Оберіть статтю';
  // saved in the app at once; sent to TALKO by the background queue
  async function submit(_token?: string) {
    const a = accounts.find((x) => x.id === f.accountId);
    if (!a) return;
    const n = normalizeAmountInput(f.amount);
    const now = new Date();
    const tmpId = 'tmp-' + SY.uid();
    enqueue({ id: SY.uid(), kind: 'add', tmpId, at: now.toISOString(), tries: 0,
      body: { type: f.type, amount: n, accountId: f.accountId, categoryId: f.categoryId, projectId: f.projectId || null, description: f.description, date: f.date },
      item: { id: tmpId, type: f.type, amount: n, currency: a.currency, accountId: f.accountId, categoryName: categories.find((c) => c.id === f.categoryId)?.name ?? '', comment: f.description, counterparty: '', occurredAt: now.toISOString(), localDate: f.date, time: f.date === todayISO() ? now.toTimeString().slice(0, 5) : null } });
    // dictated? what was corrected here is remembered for the next time (Юрій 17.12)
    VM.settle({ amount: n, accountId: f.accountId, categoryId: f.categoryId, comment: f.description }, accounts, categories);
    toast(t.saved); onClose();
  }
  void setPending; void setBusy; void setError;
  const acc = accounts.find((a) => a.id === f.accountId);
  return (
    <Sheet title={title ?? (f.type === 'expense' ? t.expense : t.incomeOne)} onClose={onClose}>
      {pending ? (
        <>
          <div className="warn">TALKO просить підтвердити запис:</div>
          <div className="answer" style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}>{typeof pending.preview === 'string' ? pending.preview : `${f.type === 'expense' ? '−' : '+'}${money(normalizeAmountInput(f.amount), acc?.currency)} · ${acc?.name} · ${cats.find((c) => c.id === f.categoryId)?.name}${f.description ? ' · ' + f.description : ''}`}</div>
          <ErrorBox error={error} />
          <div className="actions">
            <button className="btn" onClick={() => setPending(null)}>{t.edit}</button>
            <button className={'btn ' + (f.type === 'expense' ? 'expense' : 'income')} disabled={busy} onClick={() => submit(pending.token)}>{t.confirm}</button>
          </div>
        </>
      ) : (
        <>
          <div className="grid2 stack">
            <Field label={`${t.amount}${acc ? ', ' + acc.currency : ''}`}><input className="input num" inputMode="decimal" autoFocus={!amount} placeholder={amount ? undefined : 'Скільки?'} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} style={{ fontSize: 22, fontWeight: 700 }} /></Field>
            <Field label={t.account}>
              <select className="input" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
                <option value="">{t.chooseAccount}</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {money(a.balance, a.currency)}</option>)}
              </select>
            </Field>
          </div>
          <Field label={t.category}>
            <div className="chips" style={{ flexWrap: 'wrap' }}>
              {/* folders open on a tap, like everywhere in the app */}
              {ordered.filter((c) => !(c.parentId && ordered.some((p) => p.id === c.parentId))).flatMap((c) => {
                const kids = ordered.filter((x) => x.parentId === c.id);
                if (!kids.length) return [<button key={c.id} className={'chip' + (f.categoryId === c.id ? ' on' : '')} onClick={() => setF({ ...f, categoryId: c.id })}>{c.name}</button>];
                const isOpen = openFolder === c.id || (openFolder === null && kids.some((k) => k.id === f.categoryId));
                return [<button key={c.id} className={'chip' + (kids.some((k) => k.id === f.categoryId) ? ' on' : '')} onClick={() => setOpenFolder(isOpen ? '' : c.id)}>📁 {c.name} {isOpen ? '⌄' : '›'}</button>,
                  ...(isOpen ? kids.map((k) => <button key={k.id} className={'chip' + (f.categoryId === k.id ? ' on' : '')} onClick={() => setF({ ...f, categoryId: k.id })}>↳ {k.name}</button>) : [])];
              })}
              <button className="chip" onClick={() => setAllCats(!allCats)}>{allCats ? 'Лише мої' : 'Усі статті…'}</button>
            </div>
          </Field>
          <Field label={t.comment}><div className="m-micwrap"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={500} /><MicButton value={f.description} onChange={(v) => setF((x: any) => ({ ...x, description: v.slice(0, 500) }))} /></div></Field>
          <div className="grid2 stack">
            <Field label={t.project}>
              <select className="input" value={f.projectId} onChange={(e) => setF({ ...f, projectId: e.target.value })}>
                <option value="">{t.none}</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label={t.date}><input className="input" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
          </div>
          <ErrorBox error={error} />
          <div className="actions m-sticky"><button className={'btn ' + (f.type === 'expense' ? 'expense' : 'income')} disabled={!valid || busy} onClick={() => submit()}>{valid ? `${t.save} · ${money(normalizeAmountInput(f.amount), acc?.currency)}` : missing}</button></div>
        </>
      )}
    </Sheet>
  );
}

// ---------- expense / income entry ----------

/** Category icon in the «Деньги ОК» style (flat coloured glyph); inside text it takes the text's size. */
function CatEmoji({ name, type, folder, size = '1em', color }: { name: string; type?: 'income' | 'expense'; folder?: boolean; size?: number | string; color?: string }) {
  return <CatIcon name={name} type={type} folder={folder} size={size} color={color} />;
}
/** Categories kept in TALKO but not shown as buttons (not in Юрій's list). */
const HIDDEN_CATS = new Set(['відрядження']);
// 19.12 Юрій «Забери»: TALKO's built-in business categories (ids exp_…/inc_…: OPEX, COGS, Маркетинг…) are not shown in the app (kept in data)
// 24.12 Юрій: archived categories are not offered when entering; the history and reports of their years still show them
const shownCat = (c: { id?: string; name: string; archived?: boolean }) => !c.archived && !HIDDEN_CATS.has(c.name.toLowerCase().trim()) && !/^(exp|inc)_/.test(c.id ?? '');

/** Categories shown as big buttons: the personal ones and construction objects; the rest sit behind «Всі статті». */
function mainCategories(cats: TCategory[], type: 'income' | 'expense') {
  const own = cats.filter((c) => c.type === type);
  const personalRoot = own.filter((c) => !c.parentId && /особист/i.test(c.name)).map((c) => c.id);
  // personal groups made like the folders of «Деньги ОК» (Сім'я, Дім, Авто, Інвестиції): top-level, not TALKO's built-in business ones
  const isGroup = (c: TCategory) => !c.parentId && !/^(exp|inc)_/.test(c.id) && !personalRoot.includes(c.id) && own.some((x) => x.parentId === c.id);
  const main = own.filter((c) => (c.parentId && personalRoot.includes(c.parentId)) || /пв-?\s*\d/i.test(c.name) || isGroup(c) || (c.parentId && own.some((g) => g.id === c.parentId && isGroup(g))));
  return main.length ? main : own.filter((c) => !c.parentId);
}

/** Folders: categories that contain other categories, plus empty folders created in this app. */
function folderIds(cats: TCategory[]): Set<string> {
  const ids = new Set(cats.filter((c) => c.parentId).map((c) => c.parentId as string));
  try { for (const id of JSON.parse(localStorage.getItem('gok.folders') ?? '[]')) ids.add(id); } catch { /* ignore */ }
  return ids;
}
function rememberFolder(id: string) {
  try { const a = JSON.parse(localStorage.getItem('gok.folders') ?? '[]'); if (!a.includes(id)) localStorage.setItem('gok.folders', JSON.stringify([...a, id])); } catch { /* ignore */ }
}
/** The personal root («Особисті витрати» / «Особисті доходи») that new folders go under. */
function personalRoot(cats: TCategory[], type: 'income' | 'expense') {
  return cats.find((c) => c.type === type && !c.parentId && /особист/i.test(c.name)) ?? null;
}

/** Calculator line «1200+350×2» → "1900" (×÷ before +−). Returns null while incomplete. */
function evalExpr(expr: string): string | null {
  const toks = expr.replace(/,/g, '.').match(/\d+(?:\.\d+)?|[+\-×÷]/g);
  if (!toks || /[+\-×÷]$/.test(expr)) return null;
  const out: Array<number | string> = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === '×' || t === '÷') { const a = out.pop() as number; const b = Number(toks[++i]); out.push(t === '×' ? a * b : b ? a / b : NaN); }
    else out.push(/[+\-]/.test(t) ? t : Number(t));
  }
  let r = out[0] as number;
  for (let i = 1; i < out.length; i += 2) r = out[i] === '+' ? r + (out[i + 1] as number) : r - (out[i + 1] as number);
  if (!Number.isFinite(r)) return null;
  // 26.12: round to kopecks without float errors (1,005 → 1,01; 0,285 → 0,29), half away from zero
  const cents = Math.round(Number(Math.abs(r).toPrecision(12) + 'e2')) * Math.sign(r);
  return String(cents / 100).replace('.', ',');
}

const PAGE = 4;
/** A queued change laid over an entry, so the screen shows it before TALKO has it. */
function applyEdit(x: TTx, o: Extract<Op, { kind: 'edit' }>): TTx {
  return { ...x, ...(o.body.description !== undefined ? { comment: o.body.description } : {}), ...(o.body.date ? { localDate: o.body.date } : {}),
    ...(o.body.categoryId ? { categoryId: o.body.categoryId, categoryName: o.categoryName ?? x.categoryName } : {}), ...(o.body.amount ? { amount: o.body.amount } : {}), ...(o.body.time ? { time: o.body.time } : {}) };
}
/** YYYY-MM-DD of today + offset days, in the phone's time zone. */
function isoDay(offset = 0) { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
/** Day/period totals = the sum of the whole hryvnias shown on each row, like «Деньги ОК» (16.12: 2 410 vs 2 409). */
const whole = rowWhole;
function sumByCurrency(list: TTx[]) {
  const m = totals(list);
  return Object.entries(m).map(([c, v]) => money(v.toFixed(2), c)).join(' + ');
}

let sharedExpr = '';
const BANK_WAIT = 'Запис від бота вже в застосунку. Змінити його можна за хвилину, щойно він збережеться';
function TEntry({ type }: { type: 'income' | 'expense' }) {
  const { t } = useT();
  const { accounts, categories, version, toast, outbox, syncErr, enqueue, bankLocal, bankOver } = useTalko();
  // the typed amount stays when switching between «Витрати» and «Доходи»
  const [expr, setExpr] = useState(() => sharedExpr);
  useEffect(() => { sharedExpr = expr; }, [expr]);
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const [accountId, setAccountId] = useState(() => { try { return localStorage.getItem('gok.talko.acc.' + type) ?? ''; } catch { return ''; } });
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [catsOpen, setCatsOpen] = useState(false);
  const busy = false;
  const [voice, setVoice] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [hist, setHist] = useSticky('hist.' + type, false);
  const [accPick, setAccPick] = useState(false);
  const [openTx, setOpenTx] = useState<TTx | null>(null);
  const voiceComment = useRef('');
  const [edit, setEdit] = useState<{ id: string; kind: 'comment' | 'date'; value: string } | null>(null);
  useEffect(() => { if (accounts.length && !accounts.some((a) => a.id === accountId)) setAccountId(accounts[0].id); }, [accounts, accountId]);
  // today's list: shown at once from the phone's memory, refreshed from TALKO in the background,
  // with queued (not yet synced) changes laid on top
  const cacheKey = 'gok.today.' + type;
  const [base, setBaseRaw] = useState<TTx[]>(() => { const c = readCache<{ d: string; items: TTx[] }>(cacheKey, { d: '', items: [] }); return c.items; }); // offline: the last list is shown even on the next day
  const setBase = useCallback((f: (b: TTx[]) => TTx[]) => setBaseRaw((b) => { const n = f(b); writeCache(cacheKey, { d: todayISO(), items: n }); return n; }), [cacheKey]);
  // an entry kept on the phone whose sending once ended without TALKO's id: it goes to the archive again (never lost, never refused)
  useEffect(() => {
    const lost = base.filter((x) => x.id.startsWith('tmp-') && SY.realIdOf(x.id) === x.id && !SY.hasAdd(x.id));
    if (!lost.length || !categories.length) return;
    for (const x of lost) {
      const cat = categories.find((c) => c.name === x.categoryName && (!c.type || c.type === x.type));
      if (!cat) continue;
      SY.readd({ id: SY.uid(), kind: 'add', tmpId: x.id, at: x.occurredAt || new Date().toISOString(), tries: 0,
        body: { type: x.type, amount: x.amount, accountId: x.accountId, categoryId: cat.id, projectId: null, description: x.comment ?? '', date: x.localDate }, item: x });
    }
    setBase((b) => b.filter((x) => !(x.id.startsWith('tmp-') && SY.hasAdd(x.id))));
  }, [base, categories, setBase]);
  useEffect(() => {
    let alive = true;
    get('/talko/transactions' + qs({ from: isoDay(-1), to: todayISO(), type }))
      // entries that live only on the phone (not in TALKO yet) stay in the list
      .then((r) => { if (alive && !SY.sendingAdd()) setBase((old) => [...old.filter((x) => x.id.startsWith('tmp-') && SY.realIdOf(x.id) === x.id && !SY.hasAdd(x.id)), ...(r.items ?? [])]); })
      .catch(() => { /* offline: keep what we have */ });
    return () => { alive = false; };
  }, [version, type, setBase]);
  useEffect(() => SY.subscribe((e) => {
    if (e.type !== 'done') return;
    const op = e.op;
    if (op.kind === 'add' && op.item.type === type && op.item.localDate >= isoDay(-1)) {
      const id = e.realId ?? op.tmpId;
      setBase((b) => [{ ...op.item, id }, ...b.filter((x) => x.id !== id)]);
      setSel((s) => s === op.tmpId ? id : s);
    }
    if (op.kind === 'delete') setBase((b) => b.filter((x) => x.id !== op.txId));
    if (op.kind === 'edit') setBase((b) => b.map((x) => x.id !== op.txId ? x : { ...x, ...(op.body.description !== undefined ? { comment: op.body.description } : {}), ...(op.body.date ? { localDate: op.body.date } : {}), ...(op.body.categoryId ? { categoryId: op.body.categoryId, ...(op.categoryName ? { categoryName: op.categoryName } : {}) } : {}), ...(op.body.amount ? { amount: op.body.amount } : {}) }).filter((x) => x.localDate >= isoDay(-1)));
  }), [type, setBase]);
  const deleting = new Set<string>(outbox.flatMap((o) => o.kind === 'delete' ? [o.txId] : []));
  const editsOf = (id: string) => outbox.filter((o): o is Extract<Op, { kind: 'edit' }> => o.kind === 'edit' && o.txId === id);
  const pendingIds = new Set<string>([...outbox.flatMap((o) => o.kind === 'add' ? [o.tmpId] : 'txId' in o ? [o.txId] : []), ...bankLocal.map((x) => x.id)]);
  const items: TTx[] = [
    ...outbox.flatMap((o) => o.kind === 'add' && o.item.type === type ? [{ ...o.item, id: o.tmpId }] : []),
    ...bankLocal.filter((x) => x.type === type),
    ...base.map((x) => { const o = bankOver[x.id]; return o ? { ...x, categoryId: o.categoryId, categoryName: categories.find((c) => c.id === o.categoryId)?.name ?? x.categoryName, comment: o.comment } : x; }),
    // TALKO said «saved» but its list does not show it yet: the phone keeps showing it (never disappears)
    ...SY.unconfirmed().filter((x) => x.type === type),
  ].filter((x, i, a) => !deleting.has(x.id) && a.findIndex((y) => y.id === x.id) === i)
    .map((x) => editsOf(x.id).reduce((a, o) => applyEdit(a, o), x))
    .filter((x) => x.localDate >= isoDay(-1))
    .sort((a, b) => String(b.localDate).localeCompare(String(a.localDate)) || String(b.time ?? '').localeCompare(String(a.time ?? '')));
  const exp = type === 'expense';
  const amount = /[+\-×÷]/.test(expr) ? (evalExpr(expr) ?? '') : expr;
  const hasAmount = /[1-9]/.test(amount);
  useEffect(() => { if (!hasAmount) setFolder(null); }, [hasAmount]);
  const press = (k: string) => setExpr((a) => {
    if (k === '⌫') return a.slice(0, -1);
    if (k === '=') return evalExpr(a) ?? a;
    if ('+-×÷'.includes(k)) return !a ? a : /[+\-×÷]$/.test(a) ? a.slice(0, -1) + k : a + k;
    const last = a.split(/[+\-×÷]/).pop() ?? '';
    if (k === ',') return last.includes(',') ? a : a + (last ? ',' : '0,');
    if (last.includes(',') && last.split(',')[1].length >= 2) return a;
    if (a.length >= 24) return a;
    return last === '0' ? a.slice(0, -1) + k : a + k;
  });
  // the first four accounts as tiles; the chosen one is always among them (like «Деньги ОК»)
  const first = accounts.slice(0, PAGE);
  const chosen = accounts.find((a) => a.id === accountId);
  const shown = chosen && !first.some((a) => a.id === chosen.id) ? [...first.slice(0, PAGE - 1), chosen] : first;
  void page; void setPage;
  const folders = folderIds(categories.filter(shownCat));
  // 19.12 Юрій: no folders on this screen — only the categories he uses most, the most used on top; the rest via «Всі статті»
  const cats = useMemo(() => {
    const own = categories.filter((c) => c.type === type && shownCat(c));
    const isFolder = (c: TCategory) => folders.has(c.id) && !/пв-?\s*\d/i.test(c.name) && own.some((k) => k.parentId === c.id);
    const leaves = own.filter((c) => !isFolder(c));
    const used = leaves.map((c, i) => ({ c, i, s: US.scoreC(c.id) })).filter((x) => x.s > 0).sort((p, q) => q.s - p.s || p.i - q.i).map((x) => x.c);
    return used.length ? used : mainCategories(categories, type).filter((c) => !isFolder(c));
  }, [categories, type]); // eslint-disable-line react-hooks/exhaustive-deps
  const folderName = folder ? categories.find((c) => c.id === folder)?.name : null;
  const folderKids = folder ? categories.filter((c) => c.parentId === folder && shownCat(c)) : [];
  const todayTotal = items.filter((x) => x.localDate === todayISO()).reduce((s: Record<string, number>, x: TTx) => ({ ...s, [x.currency]: (s[x.currency] ?? 0) + whole(x.amount) }), {});
  const totalTxt = Object.entries(todayTotal).map(([c, v]) => money((v as number).toFixed(2), c)).join(' + ') || money('0', 'UAH');
  const pick = (id: string) => {
    if (id !== folder && folders.has(id) && categories.some((c) => c.parentId === id && shownCat(c))) { setAll(false); setFolder(id); return; }
    if (!hasAmount || busy) return; setAll(false);
    // hold on a category: recorded the same way, then the usual «Редагування» screen opens for a comment, date… (Юрій 15.12: the old chip form looked foreign)
    if (longPressed.current) { longPressed.current = false; const it = quickSave(id); if (it) setOpenTx(it); return; }
    void quickSave(id);
  };
  /** One tap on a category records the expense right away (the tap is the confirmation), like «Деньги ОК». */
  function quickSave(categoryId: string) {
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return;
    const n = normalizeAmountInput(amount);
    const cat = categories.find((c) => c.id === categoryId)?.name ?? '';
    const now = new Date();
    const tmpId = 'tmp-' + SY.uid();
    const item: TTx = { id: tmpId, type, amount: n, currency: acc.currency, accountId, categoryName: cat, comment: '', counterparty: '', occurredAt: now.toISOString(), localDate: todayISO(), time: now.toTimeString().slice(0, 5) };
    const description = voiceComment.current; voiceComment.current = '';
    VM.settle({ amount: n, accountId, categoryId, comment: description }, accounts, categories);
    const full: TTx = { ...item, comment: description, categoryId } as TTx;
    enqueue({ id: SY.uid(), kind: 'add', tmpId, at: now.toISOString(), tries: 0, body: { type, amount: n, accountId, categoryId, projectId: null, description, date: todayISO() }, item: { ...item, comment: description } });
    setSel(tmpId); setExpr(''); setFolder(null);
    return full;
  }
  /** Voice: a full phrase («100 Приват кава») is saved at once; otherwise the amount and account are filled in and you tap the category. */
  function fromVoice(d: Draft): boolean {
    if ((d.type ?? type) !== type || !d.amount) return false;
    const n = normalizeAmountInput(d.amount);
    const accId = d.accountId ?? accountId;
    const acc = accounts.find((a) => a.id === accId);
    const day = d.occurredAt ? (() => { const x = new Date(d.occurredAt!); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; })() : todayISO();
    if (acc && d.categoryId) {
      const now = new Date();
      const tmpId = 'tmp-' + SY.uid();
      const cat = categories.find((c) => c.id === d.categoryId)?.name ?? '';
      enqueue({ id: SY.uid(), kind: 'add', tmpId, at: now.toISOString(), tries: 0,
        body: { type, amount: n, accountId: acc.id, categoryId: d.categoryId, projectId: null, description: d.comment ?? '', date: day },
        item: { id: tmpId, type, amount: n, currency: acc.currency, accountId: acc.id, categoryName: cat, comment: d.comment ?? '', counterparty: '', occurredAt: now.toISOString(), localDate: day, time: now.toTimeString().slice(0, 5) } });
      VM.settle({ amount: n, accountId: acc.id, categoryId: d.categoryId, comment: d.comment ?? '' }, accounts, categories);
      setSel(tmpId);
      toast(`Записано: ${money(n, acc.currency)} · ${cat} · ${acc.name}`);
      return true;
    }
    if (d.accountId) setAccountId(d.accountId);
    voiceComment.current = d.comment ?? '';
    setExpr(n.replace('.', ','));
    toast('Сума ' + money(n, acc?.currency ?? 'UAH') + ' — оберіть статтю');
    return true;
  }
  function moveDate(i: TTx, date: string) {
    if (sel === i.id) setSel(null);
    enqueue({ id: SY.uid(), kind: 'edit', txId: i.id, at: new Date().toISOString(), tries: 0, body: { date } });
    toast(`Перенесено на ${date.split('-').reverse().slice(0, 2).join('.')}: ${i.categoryName ?? ''} ${money(i.amount, i.currency)}`);
  }
  function saveEdit(override?: typeof edit) {
    const e0 = override ?? edit;
    if (!e0) return;
    setEdit(null);
    if (e0.kind === 'date') { const it = items.find((x) => x.id === e0.id); if (it && e0.value !== todayISO()) { moveDate(it, e0.value); return; } }
    // the bank time lives in the comment (TALKO keeps only the day): keep it when the comment is rewritten
    const it = items.find((x) => x.id === e0.id);
    const keepTime = e0.kind === 'comment' && !!it?.time && new RegExp(TIME_RE).test(it?.comment ?? '') && !new RegExp(TIME_RE).test(e0.value);
    const description = keepTime ? `${e0.value.trim()} (${it!.time})`.trim() : e0.value;
    enqueue({ id: SY.uid(), kind: 'edit', txId: e0.id, at: new Date().toISOString(), tries: 0, body: e0.kind === 'comment' ? { description } : { date: e0.value } });
  }
  // long press on a category opens the full form (comment, date, project)
  const longPressed = useRef(false);
  const pressTimer = useRef<number | null>(null);
  const holdStart = () => { longPressed.current = false; pressTimer.current = window.setTimeout(() => { longPressed.current = true; }, 550); };
  const holdEnd = () => { if (pressTimer.current) window.clearTimeout(pressTimer.current); };
  // the keypad can be pulled down out of the way (only a small tab stays) and pulled back up
  const [padHidden, setPadHiddenRaw] = useState(() => { try { return localStorage.getItem('gok.padHidden') === '1'; } catch { return false; } });
  const setPadHidden = (v: boolean) => { setPadHiddenRaw(v); try { localStorage.setItem('gok.padHidden', v ? '1' : '0'); } catch { /* ignore */ } };
  const [padDy, setPadDy] = useState(0);
  // payments from PrivatBank (Telegram) that wait for a category
  const [bankPending, setBankPending] = useState(0);
  const [bankOpen, setBankOpen] = useState(false);
  const [bankTick, setBankTick] = useState(0);
  useEffect(() => {
    let alive = true;
    // transfers entered on the phone first take their bank notices off the list, so nothing already done is asked about
    const f = () => coverTransfers().finally(() => get('/bank-tg').then((r) => alive && setBankPending(r.pending ?? 0)).catch(() => {}));
    f(); const t = window.setInterval(f, 60_000);
    return () => { alive = false; window.clearInterval(t); };
  }, [bankTick, version]);
  const padTouch = useRef<{ y0: number; x0: number; lock: 0 | 1 | 2; dy: number } | null>(null);
  const padNoClick = useRef(0);
  // 21.12 Юрій: «звук є, цифр немає» — iPhone sometimes drops the click after the key's sound starts; the key now types on
  // lifting the finger (pointerup), unless the finger was dragging the keypad down
  const keyUp = (k: string) => { if (padTouch.current?.lock === 1 || Date.now() < padNoClick.current) return; press(k); };
  const padStart = (e: React.TouchEvent) => { padTouch.current = { y0: e.touches[0].clientY, x0: e.touches[0].clientX, lock: 0, dy: 0 }; };
  const padMove = (e: React.TouchEvent) => {
    const st = padTouch.current; if (!st) return;
    const dy = e.touches[0].clientY - st.y0, dx = e.touches[0].clientX - st.x0;
    if (!st.lock) { if (Math.abs(dy) < 10 && Math.abs(dx) < 10) return; st.lock = Math.abs(dy) > Math.abs(dx) ? 1 : 2; }
    if (st.lock !== 1) return;
    st.dy = dy; setPadDy(padHidden ? Math.min(0, dy) : Math.max(0, dy));
  };
  const padEnd = () => {
    const st = padTouch.current; padTouch.current = null; setPadDy(0);
    if (!st || st.lock !== 1) return;
    padNoClick.current = Date.now() + 350;
    if (!padHidden && st.dy > 50) setPadHidden(true);
    if (padHidden && st.dy < -25) setPadHidden(false);
  };
  // 19.12 Юрій «миттєво»: a key press re-renders only the amount — the grid and the list stay mounted and are rebuilt only when their data changes
  const pickRef = useRef(pick); pickRef.current = pick;
  const catSig = categories.map((c) => c.id + ':' + c.name + ':' + (c.parentId ?? '')).join(',');
  const gridEl = useMemo(() => (
          <div className="m-cats" style={hasAmount ? undefined : { display: 'none' }}>
            <button className="m-cat" onClick={() => setCatsOpen(true)}><span className="ic"><svg viewBox="0 0 448 512" width={40} height={40} fill="#a3437f"><path d="M64 32C28.7 32 0 60.7 0 96V416c0 35.3 28.7 64 64 64H384c35.3 0 64-28.7 64-64V96c0-35.3-28.7-64-64-64H64zm48 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16zm0 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16zm0 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16z" /></svg></span><span className="lbl">Всі статті</span></button>
            {cats.filter(shownCat).map((c) => (
              <button key={c.id} className="m-cat" disabled={busy} onClick={() => pickRef.current(c.id)} onPointerDown={holdStart} onPointerUp={holdEnd} onPointerLeave={holdEnd} onContextMenu={(e) => e.preventDefault()}>
                <span className="ic"><CatEmoji name={c.name} type={type} folder={folders.has(c.id) && c.id !== folder && !/пв-?\s*\d/i.test(c.name)} size={44} /></span>
                <span className="lbl">{c.name.replace(/^Витрати\s+/i, '')}</span>
              </button>
            ))}
            {/* a folder opens over the grid, like «Деньги ОК»: the grid dims, the folder's icons show under its name */}
            {folder && (
              <div className="m-fold-ov" onClick={() => setFolder(null)}>
                <div className="m-fold" onClick={(e) => e.stopPropagation()}>
                  <div className="m-fold-h">{folderName}</div>
                  <div className="m-cats">
                    {folderKids.map((c) => (
                      <button key={c.id} className="m-cat" disabled={busy} onClick={() => pickRef.current(c.id)} onPointerDown={holdStart} onPointerUp={holdEnd} onPointerLeave={holdEnd} onContextMenu={(e) => e.preventDefault()}>
                        <span className="ic"><CatEmoji name={c.name} type={type} size={44} /></span>
                        <span className="lbl">{c.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
            <div className="m-hint">{'Натисніть статтю — витрата запишеться. Утримайте — додати коментар чи дату.'}</div>
          </div>
  ), [cats, folder, catSig, type, hasAmount]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemsSig = items.map((x) => [x.id, x.amount, x.currency, x.comment, x.categoryName, x.localDate, x.time, x.accountId].join('|')).join('\n');
  const pendSig = [...pendingIds].join(',');
  const listEl = useMemo(() => (
          <TxList items={items} compact dayHeads selected={sel} pending={pendingIds} onSelect={(id) => { setSel(id); if (id.startsWith('bank-')) { toast(BANK_WAIT); return; } const it = items.find((x) => x.id === id); if (it) setOpenTx(it); }}
            onYesterday={(i) => {
              if (i.id.startsWith('bank-')) { toast(BANK_WAIT); return; } const d = new Date(); d.setDate(d.getDate() - 1);
              moveDate(i, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
            }}
            onDate={(i) => { if (i.id.startsWith('bank-')) { toast(BANK_WAIT); return; } setEdit({ id: i.id, kind: 'date', value: i.localDate ?? todayISO() }); }}
            onDelete={async (i) => {
              if (i.id.startsWith('bank-')) { toast(BANK_WAIT); return; } if (sel === i.id) setSel(null);
              enqueue({ id: SY.uid(), kind: 'delete', txId: i.id, at: new Date().toISOString(), tries: 0, item: i });
            }}
            />
  ), [itemsSig, pendSig, sel]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className={'m-entry ' + (exp ? 'exp' : 'inc')}>
      <div className="m-head">
        {/* 24.12 Юрій: the microphone top right, the «saved» mark on the left */}
        {outbox.length
          ? <button className={'m-hbtn m-sync' + (syncErr ? ' err' : '')} onClick={() => { SY.kick(); if (syncErr) toast(syncErr, true); }} aria-label="Збереження">⟳<small>{outbox.length}</small></button>
          : <span className="m-hbtn m-sync ok" title="Усе збережено">✓</span>}
        <div className="m-title">{exp ? t.expenses : t.income}</div>
        <button className="m-hbtn" onClick={() => setVoice(true)} aria-label={t.voice}>{Icons.mic}</button>
      </div>
      {/* like «Деньги ОК»: the amount and accounts scroll away with the history, and the keypad tucks away */}
      <div className={'m-scrollwrap' + (hasAmount ? ' fixed' : '')}
        onScroll={(e) => { if (!hasAmount && !padHidden && !expr && e.currentTarget.scrollTop > 8) setPadHidden(true); }}>
      <div className={'m-amount' + (expr ? '' : ' ph')} onClick={() => setPadHidden(false)}
        onTouchStart={(e) => { const t0 = e.touches[0]; swipeStart.current = { x: t0.clientX, y: t0.clientY }; }}
        onTouchEnd={(e) => {
          const s0 = swipeStart.current; swipeStart.current = null;
          if (!s0) return;
          const t1 = e.changedTouches[0];
          const dx = t1.clientX - s0.x, dy = t1.clientY - s0.y;
          if (Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy) * 1.5) {
            setExpr((v) => v.slice(0, -1));
            try { navigator.vibrate?.(10); } catch { /* ignore */ }
          }
        }}>
        <span className="m-amount-txt num">{expr ? expr : t.enterAmount}</span>
        {expr && /[+\-×÷]/.test(expr) && amount && <span className="m-amount-res num">= {amount}</span>}
        {expr && <button className="m-clear" onClick={() => { setExpr(''); voiceComment.current = ''; }} aria-label="Очистити">✕</button>}
      </div>
      <div className="m-accs">
        <div className="m-acc-grid">
          {shown.map((a) => (
            <button key={a.id} className={'m-acc' + (a.id === accountId ? ' on' : '')} onClick={() => { setAccountId(a.id); try { localStorage.setItem('gok.talko.acc.' + type, a.id); } catch { /* ignore */ } }}>
              <span className="n ellipsis">{a.name}</span><span className="b num">{money(a.balance, a.currency)}</span>
            </button>
          ))}
        </div>
        {accounts.length > PAGE && <button className="m-acc-next" onClick={() => setAccPick(true)} aria-label="Усі рахунки">›</button>}
      </div>
      {bankPending > 0 && <button className="m-bankbar" onClick={() => setBankOpen(true)}>🔔 Нові платежі з банків: {bankPending} — на яку статтю?</button>}
      {/* today's header lives in the list (sticky, replaced by the next day's while scrolling); the strip only when today is empty */}
      {!items.some((x) => x.localDate === todayISO()) && <div className="m-strip">{exp ? 'Витрачено сьогодні' : 'Отримано сьогодні'}: <b className="num">{totalTxt}</b></div>}
      <div className="m-mid">
        {gridEl}
        <div style={hasAmount ? { display: 'none' } : undefined}>
          {listEl}
          <button className="m-histlink" onClick={() => setHist(true)}>Історія</button>
        </div>
      </div>
      </div>
      {padHidden ? (
        <div className="m-padtab-wrap" onTouchStart={padStart} onTouchMove={padMove} onTouchEnd={padEnd}
          style={{ transform: padDy ? `translateY(${padDy}px)` : undefined }}>
          <button className="m-padtab" onClick={() => { if (Date.now() < padNoClick.current) return; setPadHidden(false); }} aria-label="Показати калькулятор"><span /></button>
        </div>
      ) : (
      <div className="m-pad" onTouchStart={padStart} onTouchMove={padMove} onTouchEnd={padEnd} onTouchCancel={padEnd}
        onClickCapture={(e) => { if (Date.now() < padNoClick.current) { e.preventDefault(); e.stopPropagation(); } }}
        style={{ transform: padDy ? `translateY(${padDy}px)` : undefined, transition: padDy ? 'none' : undefined }}>
        <button className="m-padgrip" onClick={() => setPadHidden(true)} aria-label="Сховати калькулятор"><span /></button>
        <div className="m-ops">{['÷', '×', '-', '+', '='].map((k) => <button key={k} onPointerDown={() => SND.play('keys')} onPointerUp={() => keyUp(k)}>{k === '-' ? '−' : k}</button>)}</div>
        <div className="m-keys">
          {[['1', ''], ['2', 'АБВГ'], ['3', 'ҐДЕЄ'], ['4', 'ЖЗИІ'], ['5', 'ЇЙКЛ'], ['6', 'МНОП'], ['7', 'РСТУ'], ['8', 'ФХЦЧ'], ['9', 'ШЩЬЮЯ'], [',', ''], ['0', ''], ['⌫', '']].map(([k, sub]) => (
            <button key={k} className={k === ',' || k === '⌫' ? 'fn' : ''} onPointerDown={() => SND.play(k === '⌫' ? 'backspace' : k === ',' ? 'comma' : 'keys')} onPointerUp={() => keyUp(k)} aria-label={k === '⌫' ? 'Backspace' : k}>
              {k === '⌫' ? <span style={{ display: 'grid', placeItems: 'center' }}>{Icons.backspace}</span> : <><span className="d">{k}</span>{sub && <span className="s">{sub}</span>}</>}
            </button>
          ))}
        </div>
      </div>
      )}
      {bankOpen && <TBankInbox onClose={() => setBankOpen(false)} onDone={() => setBankTick((x) => x + 1)} />}
      {all && (
        <Sheet title="Всі статті" onClose={() => setAll(false)}>
          <FolderManager type={type} />
          <div className="m-cats">
            {categories.filter((c) => c.type === type && shownCat(c)).map((c) => (
              <button key={c.id} className="m-cat" onClick={() => pick(c.id)}><span className="ic"><CatEmoji name={c.name} /></span><span className="lbl">{c.name}</span></button>
            ))}
          </div>
        </Sheet>
      )}
      {catsOpen && <TCategories initialType={type} onClose={() => setCatsOpen(false)} onPick={hasAmount ? (id) => { setCatsOpen(false); pick(id); } : undefined} />}
      {open && <TxSheet type={type} amount={amount.replace(',', '.')} accountId={accountId} categoryId={open} onClose={() => { setOpen(null); setExpr(''); setFolder(null); }} />}
      {voice && <TVoice defaultType={type} onClose={() => setVoice(false)} onDraft={fromVoice} />}
      {hist && <THistory type={type} onClose={() => setHist(false)} />}
      {openTx && <TEditTx tx={items.find((x) => x.id === openTx.id || x.id === SY.realIdOf(openTx.id)) ?? openTx} onClose={() => setOpenTx(null)} />}
      {accPick && <div className="m-hist"><AccountPicker title="Рахунки" value={accountId} onPick={(id) => { setAccountId(id); try { localStorage.setItem('gok.talko.acc.' + type, id); } catch { /* ignore */ } }} onClose={() => setAccPick(false)} /></div>}
      {edit && (
        <div className="m-modal" onClick={() => setEdit(null)}>
          <div className="m-modal-box" onClick={(e) => e.stopPropagation()}>
            {edit.kind === 'comment'
              ? <div className="m-micwrap">
                  <textarea className="input" rows={4} placeholder="Коментар — надиктуйте або напишіть" value={edit.value} maxLength={500} onChange={(e) => setEdit({ ...edit, value: e.target.value })} />
                  <MicButton auto value={edit.value} onChange={(v) => setEdit((x) => x ? { ...x, value: v.slice(0, 500) } : x)} />
                </div>
              : <input autoFocus type="date" className="input" value={edit.value} max={todayISO()} onChange={(e) => { const v = e.target.value; if (v) saveEdit({ ...edit, value: v }); }} />}
            <div className="m-modal-btns">
              {edit.kind === 'comment' && <button onClick={() => setEdit({ ...edit, value: '' })}>Очистити</button>}
              <button onClick={() => setEdit(null)} aria-label="Скасувати">✕</button>
              <button className="ok" disabled={busy || (edit.kind === 'date' && !edit.value)} onClick={() => saveEdit()} aria-label="Зберегти">✓</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Group categories into folders: create a folder, move a category into it (TALKO asks to confirm). */
function FolderManager({ type }: { type: 'income' | 'expense' }) {
  const { categories, toast, enqueue } = useTalko();
  const [openMgr, setOpenMgr] = useState(false);
  const [name, setName] = useState('');
  const [pending, setPending] = useState<{ catId: string; parentId: string | null; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = personalRoot(categories, type);
  const own = categories.filter((c) => c.type === type && shownCat(c));
  const folders = folderIds(categories);
  const folderList = own.filter((c) => folders.has(c.id) && c.id !== root?.id);
  const movable = own.filter((c) => !folders.has(c.id) && c.id !== root?.id && (c.parentId === root?.id || folders.has(c.parentId ?? '') || /пв-?\s*\d/i.test(c.name)));
  const nameOf = (id: string | null) => (id ? own.find((c) => c.id === id)?.name : null) ?? 'Без папки';
  // saved in the app at once; the queue makes the same change in TALKO when it can
  function create() {
    if (!name.trim()) return;
    const tmpCatId = 'tmp-cat-' + SY.uid();
    rememberFolder(tmpCatId);
    enqueue({ id: SY.uid(), kind: 'category', tmpCatId, at: new Date().toISOString(), tries: 0, body: { name: name.trim(), type, parentId: root?.id ?? null } });
    setName(''); toast('Папку створено');
  }
  function move(catId: string, parentId: string | null) {
    enqueue({ id: SY.uid(), kind: 'catmove', catId, parentId, at: new Date().toISOString(), tries: 0 });
    setPending(null); toast('Перенесено');
  }
  if (!openMgr) return <button className="btn small" style={{ marginBottom: 10 }} onClick={() => setOpenMgr(true)}>📁 Папки статей</button>;
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row" style={{ marginBottom: 8 }}>
        <input className="input grow" placeholder="Назва нової папки, напр. Дім" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        <button className="btn small primary" disabled={busy || !name.trim()} onClick={create}>Створити</button>
      </div>
      {pending && (
        <div className="warn" style={{ marginBottom: 8 }}>
          Перенести «{nameOf(pending.catId)}» у «{pending.parentId === root?.id ? 'Без папки' : nameOf(pending.parentId)}»?
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn small" onClick={() => setPending(null)}>Скасувати</button>
            <button className="btn small primary" disabled={busy} onClick={() => move(pending.catId, pending.parentId)}>Підтвердити</button>
          </div>
        </div>
      )}
      {error && <div className="error" style={{ marginBottom: 8 }}>{error}</div>}
      <div className="list">
        {movable.map((c) => (
          <div key={c.id} className="item">
            <span className="ic"><CatEmoji name={c.name} /></span>
            <div className="main"><div className="t1">{c.name}</div></div>
            <select className="input" style={{ width: 150, minHeight: 36, padding: '6px 8px' }} value={c.parentId && folders.has(c.parentId) && c.parentId !== root?.id ? c.parentId : ''} disabled={busy}
              onChange={(e) => move(c.id, e.target.value || root?.id || null)}>
              <option value="">Без папки</option>
              {folderList.map((f) => <option key={f.id} value={f.id}>📁 {f.name}</option>)}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}

const TIME_RE = '(?:[01]?\\d|2[0-3]):[0-5]\\d';
/**
 * Comment as shown under an entry: without what the row already shows — the category, the account
 * and the time (e.g. «Продукти (Дом, 13:34)» → nothing, «Кафе — Кондитерська» → «Кондитерська»).
 */
function cleanComment(c: string | null | undefined, cat?: string | null, acc?: string | null) {
  let x = String(c ?? '').trim();
  const lc = (v: unknown) => String(v ?? '').toLowerCase().trim();
  // «готівка» is already said by the cash account (Мої гроші, Дом)
  x = x.replace(/\s*[—–-]?\s*(?<!\p{L})готівк(?:а|ою|ова)(?!\p{L})/giu, '');
  const isNoise = (p: string) => { const q = lc(p).replace(/у\s*«?деньги ок»?/g, '').replace(new RegExp(TIME_RE, 'g'), '').trim(); return !q || q === lc(acc) || q === lc(cat); };
  x = x.replace(/\s*\(([^()]*)\)/g, (_m, inner: string) => { const keep = inner.split(',').filter((p) => !isNoise(p)); return keep.length ? ` (${keep.map((p) => p.trim()).join(', ')})` : ''; });
  x = x.replace(new RegExp(`\\s+${TIME_RE}$`), '').trim();
  const m = x.match(/^([^—–:,-]+?)\s*[—–:-]\s+(.+)$/);
  if (m && cat && (lc(m[1]) === lc(cat) || (lc(m[1]).length >= 4 && lc(cat).startsWith(lc(m[1]))))) x = m[2].trim();
  if ([lc(cat), lc(acc), '—'].includes(lc(x))) return '';
  return x;
}

function TxList({ items, compact, dayHeads, selected, onSelect, actions, onDelete, onYesterday, onDate, pending }: { items: TTx[]; compact?: boolean; dayHeads?: boolean; pending?: Set<string>; selected?: string | null; onSelect?: (id: string) => void; actions?: (i: TTx) => React.ReactNode; onDelete?: (i: TTx) => Promise<void>; onYesterday?: (i: TTx) => void; onDate?: (i: TTx) => void }) {
  const { t, lang } = useT();
  const { allAccounts } = useTalko();
  // Swipe like iPhone: the row follows the finger. Left — a red «Видалити» shows behind it; let go past ~80px and it
  // stays open (tap it to delete); drag on past half the width and the entry is deleted at once.
  // Right — «Вчора» and «Дата».
  const OPEN_L = 96, OPEN_R = 170;
  const [swiped, setSwiped] = useState<string | null>(null);
  const [swipedR, setSwipedR] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; x: number } | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const touch = useRef<{ id: string; x0: number; y0: number; base: number; lock: 0 | 1 | 2; w: number; last: number } | null>(null);
  const noClickUntil = useRef(0);
  const canL = !!onDelete, canR = !!(onYesterday || onDate);
  const close = () => { setSwiped(null); setSwipedR(null); };
  const remove = (i: TTx) => {
    if (!onDelete) return;
    setGone(i.id); close();
    setTimeout(() => { onDelete(i).finally(() => setGone((g) => (g === i.id ? null : g))); }, 180);
  };
  const sw = canL || canR ? (i: TTx) => ({
    onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => {
      if ((swiped && swiped !== i.id) || (swipedR && swipedR !== i.id)) close();
      const base = swiped === i.id ? -OPEN_L : swipedR === i.id ? OPEN_R : 0;
      touch.current = { id: i.id, x0: e.touches[0].clientX, y0: e.touches[0].clientY, base, lock: 0, w: e.currentTarget.getBoundingClientRect().width || 360, last: base };
    },
    onTouchMove: (e: React.TouchEvent<HTMLDivElement>) => {
      const st = touch.current; if (!st || st.id !== i.id) return;
      const dx = e.touches[0].clientX - st.x0, dy = e.touches[0].clientY - st.y0;
      if (!st.lock) { if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; st.lock = Math.abs(dx) > Math.abs(dy) ? 1 : 2; }
      if (st.lock !== 1) return;
      let x = st.base + dx;
      x = Math.min(canR ? OPEN_R + 30 : 0, Math.max(canL ? -st.w : 0, x));
      st.last = x; setDrag({ id: i.id, x });
    },
    onTouchEnd: () => {
      const st = touch.current; touch.current = null;
      if (!st || st.id !== i.id || st.lock !== 1) return;
      noClickUntil.current = Date.now() + 350;
      setDrag(null);
      const x = st.last;
      if (canL && x < -st.w * 0.5) { remove(i); return; }
      if (canL && x < -40) { setSwiped(i.id); setSwipedR(null); return; }
      if (canR && x > 60) { setSwipedR(i.id); setSwiped(null); return; }
      close();
    },
  }) : () => ({});
  // long lists (a whole year, a search through all years) are drawn in portions while scrolling, so they open at once;
  // day totals are always those of the whole day
  const PORTION = 150;
  const [limit, setLimit] = useState(PORTION);
  const more = useRef<HTMLDivElement>(null);
  const firstId = items[0]?.id;
  useEffect(() => { setLimit(PORTION); }, [firstId]);
  useEffect(() => {
    const el = more.current; if (!el) return;
    const o = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) setLimit((n) => n + PORTION); }, { rootMargin: '1200px' });
    o.observe(el); return () => o.disconnect();
  }, [limit, items.length]);
  if (!items.length) return <div className="empty">{t.nothing}</div>;
  const days: Array<[string, TTx[]]> = [];
  // one group per day, whatever order the rows came in (23.12: «Вчора: 65 ₴» over 7 rows of 940 ₴)
  let drawn = 0;
  for (const g of groupDays(items)) { if (drawn >= limit) break; days.push(g); drawn += g[1].length; }
  return (
    <>
      {days.map(([d, list]) => { const sum = sumByCurrency(list); return (
        // 26.12: «ср, 23 грудня: 2 190» over Дім rows 8 500 + 500 + 3 500 — 2 190 was that day's Моно total: the iPhone kept the
        // pinned day line painted from the list shown before. The key holds the rows and the sum, so any change builds a new line.
        <div key={d + '|' + sum + '|' + list.map((x) => x.id).join(',')}>
          {!compact && <div className="day-head"><span>{fmtDay(d, lang, t)}</span><span className="num">{sum}</span></div>}
          {compact && dayHeads && <div className="m-day">{d === todayISO() ? (list[0]?.type === 'income' ? 'Отримано сьогодні' : 'Витрачено сьогодні') : d === isoDay(-1) ? (list[0]?.type === 'income' ? 'Отримано вчора' : 'Витрачено вчора') : fmtDay(d, lang, t)}: <b className="num">{sum}</b></div>}
          <div className="list">
            {list.map((i) => {
              const x = gone === i.id ? -2000 : drag?.id === i.id ? drag.x : swiped === i.id ? -OPEN_L : swipedR === i.id ? OPEN_R : 0;
              const full = drag?.id === i.id && x < -((touch.current?.w ?? 360) * 0.5);
              return (
              <div key={i.id} className={'m-sw' + (gone === i.id ? ' gone' : '')}>
                {canL && x < 0 && (
                  <button className={'m-swdel' + (full ? ' full' : '')} aria-label="Видалити" onClick={(e) => { e.stopPropagation(); remove(i); }}>
                    <span>🗑</span><small>Видалити</small>
                  </button>
                )}
                {canR && x > 0 && (
                  <div className="m-left-acts" onClick={(e) => e.stopPropagation()}>
                    {onYesterday && <button className="m-yest" onClick={() => { close(); onYesterday(i); }}>Вчора</button>}
                    {onDate && <button className="m-dt" onClick={() => { close(); onDate(i); }}>Дата</button>}
                  </div>
                )}
                <div className={'item' + (selected === i.id ? ' sel' : '')} {...sw(i)}
                  style={{ transform: x ? `translateX(${x}px)` : undefined, transition: drag?.id === i.id ? 'none' : undefined }}
                  onClick={() => { if (Date.now() < noClickUntil.current) return; if (swiped || swipedR) { close(); return; } onSelect?.(i.id); }}>
                <span className="ic"><CatEmoji name={i.categoryName ?? ''} size={34} /></span>
                <div className="main m-2l"><div className="m-l1"><div className="t1">{i.categoryName || i.comment}</div>
                <div className={'amt num ' + (i.type === 'expense' ? 'c-expense' : 'c-income')}><span className="amt-acc">{allAccounts.find((a) => a.id === i.accountId)?.name}</span>{money(i.amount, i.currency)}</div></div>
                <div className="m-l2">{(() => { const c = cleanComment(i.comment, i.categoryName, allAccounts.find((a) => a.id === i.accountId)?.name); return c && i.categoryName ? <div className="t3">{c}</div> : <div className="t3" />; })()}<div className="amt"><small>{pending?.has(i.id) && <span className="m-pend" title="Ще не в TALKO">⟳ </span>}{((i.files ?? 0) > 0 || FQ.pendingFor(i.id).length > 0) && <span title="Є фото або документ">📎 </span>}{i.time ?? ''}</small></div></div></div>
                {selected === i.id && actions && <div className="m-actions" onClick={(e) => e.stopPropagation()}>{actions(i)}</div>}
                </div>
              </div>
              );
            })}
          </div>
        </div>
      ); })}
      {drawn < items.length && <div ref={more} className="empty">…</div>}
    </>
  );
}

// ---------- accounts + transfers ----------

function TAccounts() {
  const { t } = useT();
  const { accounts, allAccounts, totals, totalBase, baseCurrency } = useTalko();
  const archive = allAccounts.filter((a) => a.archived);
  const [open, setOpen] = useState<string | null>(null);
  const row = (a: TAccount) => (
    <div key={a.id} className="item" onClick={() => setOpen(a.id)}>
      <div className="main"><div className="t1">{a.name}</div></div>
      <div className="amt num c-balance">{money(a.balance, a.currency)}</div>
    </div>
  );
  const opened = allAccounts.find((a) => a.id === open);
  const [view, setView] = useState<'accounts' | 'transfers' | 'archive'>(() => (localStorage.getItem('gok.accView') as any) || 'accounts');
  const go = (v: typeof view) => { setView(v); try { localStorage.setItem('gok.accView', v); } catch { /* */ } };
  return (
    <>
      <div className="seg acc-seg">
        <button className={view === 'accounts' ? 'on' : ''} onClick={() => go('accounts')}>💳 Рахунки</button>
        <button className={view === 'transfers' ? 'on' : ''} onClick={() => go('transfers')}>⇄ Перекази</button>
        <button className={view === 'archive' ? 'on' : ''} onClick={() => go('archive')}>🗂 Архів</button>
      </div>
      {view === 'accounts' && (<>
        <div className="list acc-list">
          {accounts.map(row)}
        </div>
        <div className="card" style={{ marginTop: 10 }}>
          <div className="faint">{t.netWorth}</div>
          {totalBase && <div className="hero c-balance num">{money(totalBase, baseCurrency)}</div>}
          {Object.entries(totals).map(([c, v]) => <div key={c} className="faint num">{money(v, c)}</div>)}
        </div>
        {archive.length > 0 && <><div className="m-archhead">Рахунки в архіві</div><div className="list acc-list">{archive.map(row)}</div></>}
        {/* the last rows stay above the tab bar */}
        <div className="m-navpad" />
      </>)}
      {opened && <TAccountPage acc={opened} onClose={() => setOpen(null)} />}
      {view === 'transfers' && <TTransferScreen />}
      {view === 'archive' && <TTransferList days={60} />}
    </>
  );
}

/** One account: its history, and into the archive or back (24.12 Юрій). */
function TAccountPage({ acc, onClose }: { acc: TAccount; onClose: () => void }) {
  const { toast, changedAll } = useTalko();
  const [hist, setHist] = useState<null | 'expense' | 'income'>(null);
  const [busy, setBusy] = useState(false);
  if (hist) return <THistory type={hist} only={{ accountId: acc.id, all: acc.archived }} onClose={() => setHist(null)} />;
  async function move() {
    const left = Number(acc.balance) !== 0 ? ` На ньому ${money(acc.balance, acc.currency)}: ці гроші й далі рахуються в загальному капіталі.` : '';
    if (!acc.archived && !confirm(`Перенести «${acc.name}» в архів? Для нових записів рахунку не буде, а в історії та звітах він лишиться.${left}`)) return;
    setBusy(true);
    try { await post(`/own/accounts/${encodeURIComponent(acc.id)}/archive`, { archived: !acc.archived }); await changedAll(); toast(acc.archived ? `«${acc.name}» повернуто з архіву` : `«${acc.name}» в архіві`); onClose(); }
    catch (e: any) { toast(e.message, true); setBusy(false); }
  }
  return (
    <div className="m-hist m-catform">
      <div className="m-picker-top"><button onClick={onClose} aria-label="Назад">‹</button><b>{acc.name}</b><span /></div>
      <div className="hero c-balance num" style={{ textAlign: 'center', margin: '8px 0 16px' }}>{money(acc.balance, acc.currency)}</div>
      <div className="m-formgroup">
        <button className="m-frow" onClick={() => setHist('expense')}><span>Витрати з рахунку</span><span className="m-fval"><i>›</i></span></button>
        <button className="m-frow" onClick={() => setHist('income')}><span>Доходи на рахунок</span><span className="m-fval"><i>›</i></span></button>
      </div>
      <button className="m-deltr m-unarch" disabled={busy} onClick={move}>{acc.archived ? 'Повернути з архіву' : 'Перенести в архів'}</button>
    </div>
  );
}

interface TTr { id: string; talkoId?: string | null; fromAccountId: string; toAccountId: string; amount: string; amountTo: string | null; description: string; date: string; opId?: string }

function AccountPicker({ title, value, onPick, onClose }: { title: string; value: string; onPick: (id: string) => void; onClose: () => void }) {
  const { accounts } = useTalko();
  return (
    <div className="m-picker">
      <div className="m-picker-top"><button onClick={onClose} aria-label="Назад">‹</button><b>{title}</b><span /></div>
      <div className="list acc-list">
        {accounts.map((a) => (
          <div key={a.id} className="item" onClick={() => { onPick(a.id); onClose(); }}>
            <div className="main"><div className="t1">{a.name}</div></div>
            <div className="amt num c-balance">{money(a.balance, a.currency)}{a.id === value && <span className="m-check"> ✓</span>}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Transfers sent from the phone a moment ago, by their queue id, until the server lists them. */
const justSent = new Map<string, { tr: TTr; at: number }>();
function TTransferList({ days }: { days?: number }) {
  const { t, lang } = useT();
  const { allAccounts, version, outbox, toast, changed, firstDay } = useTalko();
  // the archive shows the last 60 days; older transfers are opened year by year (the history of «Деньги ОК» goes back to 2015)
  const [year, setYear] = useState<string | null>(null);
  const [cached, setCached] = useState<TTr[]>(() => readCache('gok.transfers2', [] as TTr[]));
  const [tick, setTick] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<TTr | null>(null);
  const list = useAsyncT<TTr[]>(() => get('/talko/transfers').then((r: TTr[]) => { writeCache('gok.transfers2', r); setCached(r); return r; }), [version, tick]);
  const [yearList, setYearList] = useState<TTr[] | null>(null);
  useEffect(() => {
    if (!year) return;
    let alive = true; setYearList(null);
    get('/talko/transfers' + qs({ year })).then((r: TTr[]) => alive && setYearList(r)).catch((e) => alive && (setYearList([]), toast(e.message, true)));
    return () => { alive = false; };
  }, [year, version, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const name = (id: string) => allAccounts.find((a) => a.id === id)?.name ?? '—';
  const cur = (id: string) => allAccounts.find((a) => a.id === id)?.currency ?? 'UAH';
  // queued transfers (not in TALKO yet) on top, marked ⟳
  const queued: TTr[] = outbox.flatMap((o, k) => o.kind === 'transfer' ? [{ id: 'q:' + k, fromAccountId: o.body.fromAccountId, toAccountId: o.body.toAccountId, amount: o.body.amount, amountTo: o.body.amountTo ?? null, description: o.body.description || '', opId: o.id, date: o.body.date ?? localDay(o.at) }] : []);
  // a transfer that has just left the phone's queue stays on screen until the server's list shows it
  // (17.12: «щоб він не зникав, а потім знову з'являвся, а зразу з'являвся»)
  const server = list.data ?? cached;
  const now = Date.now();
  for (const q of queued) if (q.opId) justSent.set(q.opId, { tr: { ...q, id: 's:' + q.opId }, at: now });
  const sent: TTr[] = [];
  for (const [opId, s] of justSent) {
    if (queued.some((q) => q.opId === opId)) continue;
    const twin = server.some((t) => t.fromAccountId === s.tr.fromAccountId && t.toAccountId === s.tr.toAccountId && Number(t.amount) === Number(s.tr.amount) && t.date === s.tr.date);
    if (twin || now - s.at > 120_000) justSent.delete(opId); else sent.push(s.tr);
  }
  const items = year ? (yearList ?? []).filter((x) => !hidden.has(x.id)) : [...queued, ...sent, ...server].filter((x) => !hidden.has(x.id)).slice(0, days ? 200 : 30);
  const thisYear = new Date().getFullYear(); const firstYear = Number(firstDay?.slice(0, 4)) || thisYear;
  const groups: Array<[string, TTr[]]> = [];
  // like «Деньги ОК»: «Сьогодні» is always there, even without transfers
  if (!days) groups.push([todayISO(), []]);
  for (const x of items) { const g = groups.find((q) => q[0] === x.date); if (g) g[1].push(x); else groups.push([x.date, [x]]); }
  if (list.loading && !list.data && !cached.length && !queued.length && days) return <div className="faint" style={{ padding: 12 }}>Завантаження…</div>;
  if (days && !items.length && firstYear >= thisYear) return <div className="faint" style={{ padding: 12 }}>Переказів, зроблених у застосунку, ще немає.</div>;
  async function remove(x: TTr, asked = false) {
    if (!asked && !confirm(`Видалити переказ ${name(x.fromAccountId)} → ${name(x.toAccountId)} на ${money(x.amount, cur(x.fromAccountId))}?`)) { setNonce((v) => v + 1); return; }
    setHidden((h) => new Set(h).add(x.id));
    try { await del(`/talko/transfers/${encodeURIComponent(x.id)}`); toast(`Переказ видалено: ${name(x.fromAccountId)} → ${name(x.toAccountId)}`); await changed(); setTick((v) => v + 1); }
    catch (e: any) { setHidden((h) => { const n = new Set(h); n.delete(x.id); return n; }); toast('Не видалено: ' + (e?.message ?? e), true); }
  }
  return (
    <div className="m-trlist">
      {days && firstYear < thisYear && (
        <select className="input" value={year ?? ''} onChange={(e) => setYear(e.target.value || null)} aria-label="Період" style={{ marginBottom: 8 }}>
          <option value="">Останні 60 днів</option>
          {Array.from({ length: thisYear - firstYear + 1 }, (_, i) => String(thisYear - i)).map((y) => <option key={y} value={y}>{y} рік</option>)}
        </select>
      )}
      {year && !yearList && <div className="faint" style={{ padding: 12 }}>Завантаження…</div>}
      {days && !groups.length && !(year && !yearList) && <div className="faint" style={{ padding: 12 }}>Переказів за цей час немає.</div>}
      {groups.map(([d, xs]) => (
        <div key={d}>
          <div className="m-day">{fmtDay(d, lang, t)}</div>
          {!xs.length && <div className="faint" style={{ textAlign: 'center', padding: '6px 0' }}>Переказів немає</div>}
          {xs.map((x) => {
            const fx = x.amountTo && cur(x.fromAccountId) !== cur(x.toAccountId);
            const row = (
              <div className="m-tr" onClick={() => { if (x.id.startsWith('s:')) return; if (!x.id.startsWith('q:')) setOpen(x); else if ((x as any).opId && confirm('Прибрати цей переказ? Він ще не збережений на сервері.')) SY.discard((x as any).opId); }}>
                <div><div>{name(x.fromAccountId)} → {name(x.toAccountId)}</div><small>{fx ? fxRateText(Number(x.amount), cur(x.fromAccountId), Number(x.amountTo), cur(x.toAccountId)) + (x.description ? ' · ' + x.description : '') : (x.description || fmtDay(d, lang, t))}</small></div>
                <div className="num c-expense">{money(x.amount, cur(x.fromAccountId))}{fx && ` (${money(x.amountTo!, cur(x.toAccountId))})`}</div>
              </div>
            );
            return !x.id.startsWith('q:') && !x.id.startsWith('s:') ? <SwipeDel key={x.id + ':' + nonce} onDelete={() => remove(x)}>{row}</SwipeDel> : <div key={x.id}>{row}</div>;
          })}
        </div>
      ))}
      {open && <TTransferEdit tr={open} onClose={() => setOpen(null)} onDelete={() => { const x = open; setOpen(null); remove(x, true); }} onSaved={async () => { setOpen(null); await changed(); setTick((v) => v + 1); }} />}
    </div>
  );
}

/** Rate of an exchange as «курс 1 $ = 45,50 ₴» (the foreign currency is always the «1»). */
function fxRateText(a: number, ca: string, b: number, cb: string) {
  if (!(a > 0 && b > 0)) return '';
  const sym = (c: string) => ({ UAH: '₴', USD: '$', EUR: '€' } as Record<string, string>)[c] ?? c;
  const [one, oc, other, xc] = ca === 'UAH' ? [b, cb, a, ca] : [a, ca, b, cb];
  return `курс 1 ${sym(oc)} = ${(other / one).toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} ${sym(xc)}`;
}

/** «1 $ = 45,5 ₴»: two amounts and two rates that follow each other, like the exchange window of «Деньги ОК». */
function FxDialog({ fromCur, toCur, amount, amountTo, onDone, onClose }: { fromCur: string; toCur: string; amount: string; amountTo: string; onDone: (a: string, b: string) => void; onClose: () => void }) {
  const n = (v: string) => Number(normalizeAmountInput(v || '0')) || 0;
  const r4 = (x: number, k = 4) => (Math.round(x * 10 ** k) / 10 ** k).toString();
  const [a, setA] = useState(amount); const [b, setB] = useState(amountTo);
  const [rate, setRate] = useState(() => n(amount) > 0 && n(amountTo) > 0 ? r4(n(amountTo) / n(amount)) : '');
  const [rev, setRev] = useState(() => n(amount) > 0 && n(amountTo) > 0 ? r4(n(amount) / n(amountTo), 7) : '');
  const clean = (v: string) => v.replace(/[^\d.,]/g, '');
  const fromRate = (r: number, base = a) => { if (r > 0 && n(base) > 0) setB(r4(n(base) * r, 2)); };
  return (
    <div className="m-modal" onClick={onClose}>
      <div className="m-modal-box m-fx" onClick={(e) => e.stopPropagation()}>
        <label className="m-fxrow"><span>{fromCur}:</span><input autoFocus className="input num" inputMode="decimal" placeholder="Сума переказу" value={a}
          onChange={(e) => { const v = clean(e.target.value); setA(v); fromRate(n(rate), v); }} /></label>
        <label className="m-fxrow"><span>{toCur}:</span><input className="input num" inputMode="decimal" placeholder="Буде зараховано" value={b}
          onChange={(e) => { const v = clean(e.target.value); setB(v); if (n(a) > 0 && n(v) > 0) { setRate(r4(n(v) / n(a))); setRev(r4(n(a) / n(v), 7)); } }} /></label>
        <div className="faint" style={{ textAlign: 'center' }}>Обмінний курс</div>
        <label className="m-fxrow"><span>1 {fromCur} =</span><input className="input num" inputMode="decimal" value={rate}
          onChange={(e) => { const v = clean(e.target.value); setRate(v); const r = n(v); setRev(r > 0 ? r4(1 / r, 7) : ''); fromRate(r); }} /><span>{toCur}</span></label>
        <label className="m-fxrow"><span>1 {toCur} =</span><input className="input num" inputMode="decimal" value={rev}
          onChange={(e) => { const v = clean(e.target.value); setRev(v); const r = n(v) > 0 ? 1 / n(v) : 0; setRate(r > 0 ? r4(r) : ''); fromRate(r); }} /><span>{fromCur}</span></label>
        <div className="m-modal-btns">
          <button onClick={onClose}>Скасувати</button>
          <button className="ok" disabled={!(n(a) > 0 && n(b) > 0 && n(rate) > 0)} onClick={() => onDone(a, b)}>OK</button>
        </div>
      </div>
    </div>
  );
}

/** One transfer opened from the list: date, comment, sums; «Видалити…» at the bottom. */
function TTransferEdit({ tr, onClose, onSaved, onDelete }: { tr: TTr; onClose: () => void; onSaved: () => void; onDelete: () => void }) {
  const { accounts, toast } = useTalko();
  // 21.12 Юрій: the accounts can be changed too — tap «Списати з» / «Зарахувати на»
  const [fromId, setFromId] = useState(tr.fromAccountId); const [toId, setToId] = useState(tr.toAccountId);
  const [pick, setPick] = useState<'from' | 'to' | null>(null);
  const from = accounts.find((a) => a.id === fromId); const to = accounts.find((a) => a.id === toId);
  const fx = !!(from && to && from.currency !== to.currency);
  const [date, setDate] = useState(tr.date);
  const [comment, setComment] = useState(tr.description ?? '');
  const [amount, setAmount] = useState(String(Number(tr.amount)));
  const [amountTo, setAmountTo] = useState(tr.amountTo ? String(Number(tr.amountTo)) : '');
  const [fxOpen, setFxOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const n = (v: string) => Number(normalizeAmountInput(v || '0')) || 0;
  async function save() {
    const body: any = {};
    if (date !== tr.date) body.date = date;
    if ((comment || '') !== (tr.description || '')) body.description = comment.trim();
    if (n(amount) !== Number(tr.amount)) body.amount = normalizeAmountInput(amount);
    if (fx && n(amountTo) !== Number(tr.amountTo ?? 0)) body.amountTo = normalizeAmountInput(amountTo);
    if (fromId !== tr.fromAccountId) body.fromAccountId = fromId;
    if (toId !== tr.toAccountId) body.toAccountId = toId;
    if (fromId === toId) { toast('Рахунки мають бути різні', true); return; }
    if (fx && !(n(amountTo) > 0)) { setFxOpen(true); return; }
    if (!Object.keys(body).length) { onClose(); return; }
    setBusy(true);
    try { await put(`/talko/transfers/${encodeURIComponent(tr.id)}`, body); toast('Переказ змінено'); onSaved(); }
    catch (e: any) { toast('Не змінено: ' + (e?.message ?? e), true); setBusy(false); }
  }
  if (pick) return <AccountPicker title={pick === 'from' ? 'Списати з рахунку' : 'Зарахувати на рахунок'} value={pick === 'from' ? fromId : toId} onPick={(id) => { if (pick === 'from') setFromId(id); else setToId(id); }} onClose={() => setPick(null)} />;
  return (
    <div className="m-hist">
      <div className="m-picker-top m-edtop"><button onClick={onClose}>Скасувати</button><b>Редагування</b><button disabled={busy || !(n(amount) > 0)} onClick={save}>{busy ? '…' : 'OK'}</button></div>
      <div className="m-trform">
        <div className="m-lbl">Списати з рахунку</div>
        <button className="m-accrow" onClick={() => setPick('from')}><span>{from?.name ?? '—'}</span><span className="num c-balance">{from ? money(from.balance, from.currency) : ''} ›</span></button>
        <div className="m-lbl">Зарахувати на рахунок</div>
        <button className="m-accrow" onClick={() => setPick('to')}><span>{to?.name ?? '—'}</span><span className="num c-balance">{to ? money(to.balance, to.currency) : ''} ›</span></button>
        <div className="m-trbtns">
          <label className="m-gbtn">{date === todayISO() ? 'Сьогодні' : fmtDay(date, 'uk', { today: 'Сьогодні', yesterday: 'Вчора' })}<input type="date" value={date} max={todayISO()} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
          <div className="m-micwrap"><input className="m-gbtn" placeholder="Коментар" value={comment} maxLength={500} onChange={(e) => setComment(e.target.value)} /><MicButton value={comment} onChange={(v) => setComment(v.slice(0, 500))} /></div>
          {fx
            ? <button className="m-gbtn num" onClick={() => setFxOpen(true)}>{money(normalizeAmountInput(amount), from!.currency)} → {money(normalizeAmountInput(amountTo || '0'), to!.currency)}</button>
            : <input className="m-gbtn num" inputMode="decimal" placeholder="Сума" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ''))} />}
        </div>
      </div>
      <button className="m-deltr" onClick={() => { if (confirm('Видалити цей переказ?')) onDelete(); }}>Видалити…</button>
      {fxOpen && <FxDialog fromCur={from!.currency} toCur={to!.currency} amount={amount} amountTo={amountTo} onClose={() => setFxOpen(false)} onDone={(a, b) => { setAmount(a); setAmountTo(b); setFxOpen(false); }} />}
    </div>
  );
}

function TTransferScreen() {
  const { accounts, toast, enqueue } = useTalko();
  const [fromId, setFromId] = useState(() => localStorage.getItem('gok.tr.from') ?? '');
  const [toId, setToId] = useState(() => localStorage.getItem('gok.tr.to') ?? '');
  const [pick, setPick] = useState<'from' | 'to' | null>(null);
  const [date, setDate] = useState(todayISO());
  const [comment, setComment] = useState('');
  const [amount, setAmount] = useState('');
  const [amountTo, setAmountTo] = useState('');
  const [fxOpen, setFxOpen] = useState(false);
  const busy = false;
  const from = accounts.find((a) => a.id === fromId); const to = accounts.find((a) => a.id === toId);
  const fx = !!(from && to && from.currency !== to.currency);
  const n = (v: string) => Number(normalizeAmountInput(v));
  const valid = !!(from && to && from.id !== to.id && n(amount) > 0 && (!fx || n(amountTo) > 0));
  const setAcc = (k: 'from' | 'to', id: string) => {
    if (k === 'from') { setFromId(id); try { localStorage.setItem('gok.tr.from', id); } catch { /* */ } }
    else { setToId(id); try { localStorage.setItem('gok.tr.to', id); } catch { /* */ } }
  };
  function submit() {
    if (!valid) return;
    const n = normalizeAmountInput(amount);
    enqueue({ id: SY.uid(), kind: 'transfer', at: new Date().toISOString(), tries: 0, fromCurrency: from!.currency, toCurrency: to!.currency,
      body: { fromAccountId: fromId, toAccountId: toId, amount: n, amountTo: fx ? normalizeAmountInput(amountTo) : undefined, description: comment.trim() || undefined, date: date !== todayISO() ? date : undefined } });
    setAmount(''); setAmountTo(''); setComment(''); setDate(todayISO());
    toast(`Переказ: ${from!.name} → ${to!.name} · ${money(n, from!.currency)}`);
  }
  if (pick) return <AccountPicker title={pick === 'from' ? 'Списати з рахунку' : 'Зарахувати на рахунок'} value={pick === 'from' ? fromId : toId} onPick={(id) => setAcc(pick, id)} onClose={() => setPick(null)} />;
  return (
    <>
      <div className="m-trform">
        <div className="m-lbl">Списати з рахунку</div>
        <button className="m-accrow" onClick={() => setPick('from')}><span>{from?.name ?? 'Оберіть рахунок'}</span><span className="num c-balance">{from ? money(from.balance, from.currency) : ''} ›</span></button>
        <div className="m-lbl">Зарахувати на рахунок</div>
        <button className="m-accrow" onClick={() => setPick('to')}><span>{to?.name ?? 'Оберіть рахунок'}</span><span className="num c-balance">{to ? money(to.balance, to.currency) : ''} ›</span></button>
        <div className="m-trbtns">
          <label className="m-gbtn">{date === todayISO() ? 'Сьогодні' : fmtDay(date, 'uk', { today: 'Сьогодні', yesterday: 'Вчора' })}<input type="date" value={date} max={todayISO()} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
          <div className="m-micwrap"><input className="m-gbtn" placeholder="Коментар" value={comment} maxLength={500} onChange={(e) => setComment(e.target.value)} /><MicButton value={comment} onChange={(v) => setComment(v.slice(0, 500))} /></div>
          <div className="m-sumrow">
            {fx
              ? <button className="m-gbtn num" onClick={() => setFxOpen(true)}>{n(amount) > 0 && n(amountTo) > 0 ? `${money(normalizeAmountInput(amount), from!.currency)} → ${money(normalizeAmountInput(amountTo), to!.currency)}` : 'Сума'}</button>
              : <input className="m-gbtn num" inputMode="decimal" placeholder="Сума" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ''))} onKeyDown={(e) => e.key === 'Enter' && submit()} />}
            <button className="m-ok" disabled={!valid || busy} onClick={submit} aria-label="Провести переказ">{busy ? '…' : '✓'}</button>
          </div>
          {from && to && from.id === to.id && <div className="faint" style={{ textAlign: 'center' }}>Оберіть різні рахунки</div>}
        </div>
      </div>
      <TTransferList />
      {fxOpen && from && to && <FxDialog fromCur={from.currency} toCur={to.currency} amount={amount} amountTo={amountTo} onClose={() => setFxOpen(false)} onDone={(x, y) => { setAmount(x); setAmountTo(y); setFxOpen(false); }} />}
    </>
  );
}

function TTransfer({ onClose, draft }: { onClose: () => void; draft?: { fromAccountId?: string | null; toAccountId?: string | null; amount?: string | null } }) {
  const { t } = useT();
  const { accounts, toast, enqueue } = useTalko();
  const [f, setF] = useState({ fromAccountId: draft?.fromAccountId ?? '', toAccountId: draft?.toAccountId ?? '', amount: draft?.amount ?? '', amountTo: '', description: '' });
  const [pending, setPending] = useState<{ token: string; preview: any } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const from = accounts.find((a) => a.id === f.fromAccountId); const to = accounts.find((a) => a.id === f.toAccountId);
  const fx = from && to && from.currency !== to.currency;
  const valid = from && to && from.id !== to.id && Number(normalizeAmountInput(f.amount)) > 0 && (!fx || Number(normalizeAmountInput(f.amountTo)) > 0);
  // saved in the app at once; the queue sends it to TALKO when it can
  async function submit(_token?: string) {
    if (!valid) return;
    const n = normalizeAmountInput(f.amount);
    enqueue({ id: SY.uid(), kind: 'transfer', at: new Date().toISOString(), tries: 0, fromCurrency: from!.currency, toCurrency: to!.currency,
      body: { fromAccountId: f.fromAccountId, toAccountId: f.toAccountId, amount: n, amountTo: fx ? normalizeAmountInput(f.amountTo) : undefined, description: f.description.trim() || undefined } });
    toast(`Переказ: ${from!.name} → ${to!.name} · ${money(n, from!.currency)}`); onClose();
  }
  const rate = fx && Number(normalizeAmountInput(f.amount)) > 0 && Number(normalizeAmountInput(f.amountTo)) > 0
    ? (Math.max(Number(normalizeAmountInput(f.amount)), Number(normalizeAmountInput(f.amountTo))) / Math.min(Number(normalizeAmountInput(f.amount)), Number(normalizeAmountInput(f.amountTo)))).toFixed(4) : null;
  return (
    <Sheet title={t.transfer} onClose={onClose}>
      {pending ? (
        <>
          <div className="warn">Перевірте переказ (ще не записано):</div>
          <div className="answer" style={{ marginTop: 10 }}>
            {from?.name}: −{money(normalizeAmountInput(f.amount), from?.currency)} → {to?.name}: +{money(normalizeAmountInput(fx ? f.amountTo : f.amount), to?.currency)}
            {rate && <div className="faint">{t.rate}: {rate}</div>}
          </div>
          <ErrorBox error={error} />
          <div className="actions"><button className="btn" onClick={() => setPending(null)}>{t.edit}</button><button className="btn primary" onClick={() => submit(pending.token)}>{t.confirm}</button></div>
        </>
      ) : (
        <>
          <div className="grid2">
            <Field label={t.from}><select className="input" value={f.fromAccountId} onChange={(e) => setF({ ...f, fromAccountId: e.target.value })}><option value="">{t.chooseAccount}</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {money(a.balance, a.currency)}</option>)}</select></Field>
            <Field label={t.to}><select className="input" value={f.toAccountId} onChange={(e) => setF({ ...f, toAccountId: e.target.value })}><option value="">{t.chooseAccount}</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {money(a.balance, a.currency)}</option>)}</select></Field>
            <Field label={`${t.amountSent}${from ? ', ' + from.currency : ''}`}><input className="input num" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
            {fx && <Field label={`${t.amountReceived}, ${to!.currency}`}><input className="input num" inputMode="decimal" value={f.amountTo} onChange={(e) => setF({ ...f, amountTo: e.target.value })} /></Field>}
          </div>
          {rate && <p className="faint">{t.rate}: {rate}</p>}
          <Field label={t.comment}><div className="m-micwrap"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={500} /><MicButton value={f.description} onChange={(v) => setF((x: any) => ({ ...x, description: v.slice(0, 500) }))} /></div></Field>
          <p className="faint">{t.transferNotIncome}</p>
          <ErrorBox error={error} />
          <div className="actions"><button className="btn primary" disabled={!valid} onClick={() => submit()}>{t.makeTransfer}</button></div>
        </>
      )}
    </Sheet>
  );
}

// ---------- feed ----------

// ---------- one entry, full screen (like «Деньги ОК» → Редагування) ----------

/** Photos are shrunk on the phone before upload (long side 1600 px, JPEG) — a 5 MB photo becomes ~300 KB. */
async function fileToUpload(f: File): Promise<{ name: string; contentType: string; data: string }> {
  const toB64 = (b: Blob) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = () => bad(r.error); r.readAsDataURL(b); });
  if (f.type.startsWith('image/') && !/gif|svg/.test(f.type)) {
    try {
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise<Blob | null>((ok) => c.toBlob(ok, 'image/jpeg', 0.82));
      if (blob) return { name: (f.name || 'photo').replace(/\.\w+$/, '') + '.jpg', contentType: 'image/jpeg', data: await toB64(blob) };
    } catch { /* HEIC the browser cannot read: send as is */ }
  }
  if (f.size > 10 * 1024 * 1024) throw new Error('Файл більший за 10 МБ');
  return { name: f.name || 'document', contentType: f.type || 'application/octet-stream', data: await toB64(f) };
}

interface TFile { id: number; name: string; url: string; contentType: string }

/** Photos, files and scans one operation can hold. */
const MAX_FILES = 10;

/** One row that slides left under the finger like an iPhone list: «Видалити» behind it, a long swipe deletes at once. */
function SwipeDel({ onDelete, children }: { onDelete: () => void; children: React.ReactNode }) {
  const OPEN = 96;
  const [x, setX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [gone, setGone] = useState(false);
  const st = useRef<{ x0: number; y0: number; base: number; lock: 0 | 1 | 2; w: number; last: number } | null>(null);
  const noClick = useRef(0);
  const del = () => { setGone(true); setX(-2000); setTimeout(onDelete, 200); };
  return (
    <div className={'m-sw' + (gone ? ' gone' : '')}>
      {x < 0 && (
        <button className={'m-swdel' + (dragging && x < -(st.current?.w ?? 360) * 0.5 ? ' full' : '')} aria-label="Видалити" onClick={(e) => { e.stopPropagation(); del(); }}>
          <span>🗑</span><small>Видалити</small>
        </button>
      )}
      <div className="m-swrow" style={{ transform: x ? `translateX(${x}px)` : undefined, transition: dragging ? 'none' : undefined }}
        onClickCapture={(e) => { if (Date.now() < noClick.current || x) { e.preventDefault(); e.stopPropagation(); if (x && !gone) setX(0); } }}
        onTouchStart={(e) => { st.current = { x0: e.touches[0].clientX, y0: e.touches[0].clientY, base: x, lock: 0, w: e.currentTarget.getBoundingClientRect().width || 360, last: x }; }}
        onTouchMove={(e) => {
          const t = st.current; if (!t) return;
          const dx = e.touches[0].clientX - t.x0, dy = e.touches[0].clientY - t.y0;
          if (!t.lock) { if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; t.lock = Math.abs(dx) > Math.abs(dy) ? 1 : 2; }
          if (t.lock !== 1) return;
          const nx = Math.min(0, Math.max(-t.w, t.base + dx)); t.last = nx; setDragging(true); setX(nx);
        }}
        onTouchEnd={() => {
          const t = st.current; st.current = null; setDragging(false);
          if (!t || t.lock !== 1) return;
          noClick.current = Date.now() + 350;
          if (t.last < -t.w * 0.5) del(); else setX(t.last < -40 ? -OPEN : 0);
        }}>
        {children}
      </div>
    </div>
  );
}
const b64ToBlob = (data: string, type: string) => { const bin = atob(data); const b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return new Blob([b], { type }); };
const ShareIcon = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v12" /><path d="M8 7l4-4 4 4" /><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
  </svg>
);

/** Crop like a scanner app: drag the 4 corners onto the edges of the sheet; the page is straightened after. */
function CropEditor({ src, corners, onDone, onCancel, onRetake }: { src: HTMLCanvasElement; corners: Pt[]; onDone: (c: Pt[]) => void; onCancel: () => void; onRetake?: () => void }) {
  const [pts, setPts] = useState<Pt[]>(corners);
  const url = useMemo(() => src.toDataURL('image/jpeg', 0.85), [src]);
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const drag = useRef<{ i: number; dx: number; dy: number } | null>(null);
  useEffect(() => {
    const el = boxRef.current; if (!el) return;
    const fit = () => {
      const k = Math.min((el.clientWidth - 32) / src.width, (el.clientHeight - 32) / src.height);
      setBox({ w: src.width * k, h: src.height * k });
    };
    fit(); window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit);
  }, [src]);
  const k = box.w ? box.w / src.width : 0;
  const svgRef = useRef<SVGSVGElement>(null);
  const toImg = (e: React.PointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  };
  const down = (i: number) => (e: React.PointerEvent<SVGGElement>) => {
    e.preventDefault(); svgRef.current?.setPointerCapture?.(e.pointerId);
    const p = toImg(e); drag.current = { i, dx: pts[i].x - p.x, dy: pts[i].y - p.y };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current; if (!d) return;
    const p = toImg(e);
    const x = Math.min(src.width, Math.max(0, p.x + d.dx)), y = Math.min(src.height, Math.max(0, p.y + d.dy));
    setPts((a) => a.map((q, j) => (j === d.i ? { x, y } : q)));
  };
  const up = () => { drag.current = null; };
  const poly = pts.map((p) => `${p.x * k},${p.y * k}`).join(' ');
  const r = 22;
  return (
    <div className="m-hist m-crop">
      <div className="m-picker-top"><button onClick={onCancel} aria-label="Скасувати">‹</button><b>Обрізати</b>
        <button className="m-crop-reset" onClick={() => setPts([{ x: 0, y: 0 }, { x: src.width, y: 0 }, { x: src.width, y: src.height }, { x: 0, y: src.height }])}>Усе фото</button></div>
      <div className="m-crop-area" ref={boxRef}>
        {box.w > 0 && (
          <div className="m-crop-box" style={{ width: box.w, height: box.h }}>
            <img src={url} alt="" draggable={false} />
            <svg ref={svgRef} width={box.w} height={box.h} onPointerMove={move} onPointerUp={up} onPointerCancel={up} style={{ touchAction: 'none' }}>
              <path d={`M0,0H${box.w}V${box.h}H0Z M${poly.split(' ').join(' L')}Z`} fill="rgba(0,0,0,.55)" fillRule="evenodd" />
              <polygon points={poly} fill="none" stroke="#2f8bff" strokeWidth={2} />
              {pts.map((p, i) => (
                <g key={i} onPointerDown={down(i)}>
                  <circle cx={p.x * k} cy={p.y * k} r={r} fill="transparent" />
                  <circle cx={p.x * k} cy={p.y * k} r={11} fill="rgba(47,139,255,.25)" stroke="#2f8bff" strokeWidth={3} />
                </g>
              ))}
            </svg>
          </div>
        )}
      </div>
      <div className="m-scanbtns">
        {onRetake ? <button onClick={onRetake}>📷 Перезняти</button> : <button onClick={onCancel}>Скасувати</button>}
        <button className="ok" onClick={() => onDone(pts)}>Готово</button>
      </div>
    </div>
  );
}

function TEditTx({ tx, onClose }: { tx: TTx; onClose: () => void }) {
  const { accounts, allAccounts, categories, enqueue, toast, outbox } = useTalko();
  const [mode, setMode] = useState<null | 'account' | 'category' | 'amount' | 'date' | 'time'>(null);
  const [val, setVal] = useState('');
  const [note, setNote] = useState(() => cleanComment(tx.comment, tx.categoryName, allAccounts.find((a) => a.id === tx.accountId)?.name));
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [files, setFiles] = useState<TFile[] | null>(null);
  const [uploading, setUploading] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [scan, setScan] = useState<ScanPage[] | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [crop, setCrop] = useState<{ src: HTMLCanvasElement; corners: Pt[]; index: number | null } | null>(null);
  const pending = tx.id.startsWith('tmp-') && SY.realIdOf(tx.id) === tx.id;
  const acc = allAccounts.find((a) => a.id === tx.accountId);
  const exp = tx.type === 'expense';
  const [queued, setQueued] = useState<FQ.QFile[]>(() => FQ.pendingFor(tx.id));
  // a document whose own entry was lost is offered only on entries of the same day (the 09.12 scan belongs to МебТех, not to every entry)
  const lostHere = () => FQ.orphans().filter((f) => { const d = new Date(f.at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === tx.localDate; });
  const [lost, setLost] = useState<FQ.QFile[]>(lostHere);
  // a just-entered expense opens with the comment field ready to type in
  useEffect(() => { if (pending && !note) noteRef.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => FQ.subscribe((e) => {
    setQueued(FQ.pendingFor(tx.id)); setLost(lostHere());
    if (e.type === 'sent' && e.txId === SY.realIdOf(tx.id)) setFiles((x) => (x ?? []).some((f) => f.id === e.result.id) ? x : [...(x ?? []), e.result]);
    if (e.type === 'failed' && FQ.pendingFor(tx.id).some((f) => f.id === e.file.id)) toast('Не вдалося зберегти файл: ' + e.message + ' — він збережений у телефоні', true);
  }), [tx.id]);
  useEffect(() => {
    if (pending) { setFiles([]); return; }
    let alive = true;
    get('/talko/transactions/' + encodeURIComponent(SY.realIdOf(tx.id)) + '/files').then((r) => alive && setFiles(r)).catch(() => alive && setFiles((x) => x ?? []));
    return () => { alive = false; };
  }, [tx.id, pending]);
  const edit = (body: SY.EditBody, extra?: { categoryName?: string }) => enqueue({ id: SY.uid(), kind: 'edit', txId: tx.id, at: new Date().toISOString(), tries: 0, body,
    prev: { amount: tx.amount, type: tx.type, accountId: tx.accountId }, ...(extra ?? {}) });
  function moveAccount(accountId: string) {
    const a = accounts.find((x) => x.id === accountId);
    if (!a || accountId === tx.accountId) return;
    if (a.currency !== tx.currency) { toast('Інша валюта рахунку — оберіть рахунок у ' + tx.currency, true); return; }
    if (!tx.categoryId && !pending) { toast('Не вдалося визначити статтю — оновіть список і спробуйте ще', true); return; }
    // TALKO cannot move an operation between accounts: the old one is removed and the same one is written on the new account
    const now = new Date();
    const [y, mo, d] = tx.localDate.split('-').map(Number); const [h, mi] = (tx.time ?? now.toTimeString().slice(0, 5)).split(':').map(Number);
    const at = new Date(y, mo - 1, d, h, mi).toISOString();
    const tmpId = 'tmp-' + SY.uid();
    enqueue({ id: SY.uid(), kind: 'delete', txId: tx.id, at: now.toISOString(), tries: 0, item: tx });
    enqueue({ id: SY.uid(), kind: 'add', tmpId, at, tries: 0,
      body: { type: tx.type, amount: tx.amount, accountId, categoryId: tx.categoryId ?? '', projectId: tx.projectId ?? null, description: tx.comment === '—' ? '' : tx.comment, date: tx.localDate },
      item: { ...tx, id: tmpId, accountId, currency: a.currency } });
    toast(`Перенесено на ${a.name}`); onClose();
  }
  function save() {
    const v = val.trim();
    if (mode === 'amount') { const n = normalizeAmountInput(v); if (!(Number(n) > 0)) { toast('Невірна сума', true); return; } if (Number(n) !== Number(tx.amount)) edit({ amount: n }); }
    if (mode === 'date' && v && v !== tx.localDate) edit({ date: v });
    if (mode === 'time' && /^\d{2}:\d{2}$/.test(v)) {
      // a bank time written in the comment would win, so it is changed there too
      const re = new RegExp(TIME_RE);
      edit(re.test(tx.comment ?? '') ? { time: v, day: tx.localDate, description: (tx.comment ?? '').replace(re, v) } : { time: v, day: tx.localDate });
    }
    setMode(null);
  }
  function applyTime(v: string) {
    if (!/^\d{2}:\d{2}$/.test(v) || v === tx.time) return;
    const re = new RegExp(TIME_RE);
    edit(re.test(tx.comment ?? '') ? { time: v, day: tx.localDate, description: (tx.comment ?? '').replace(re, v) } : { time: v, day: tx.localDate });
  }
  function saveComment(raw: string) {
    const v = raw.trim();
    const re = new RegExp(TIME_RE);
    const keep = !!tx.time && re.test(tx.comment ?? '') && !re.test(v);
    edit({ description: keep ? `${v} (${tx.time})`.trim() : v });
  }
  async function addScanPage(f: File | undefined) {
    if (camRef.current) camRef.current.value = '';
    if (!f) return;
    setScanBusy(true);
    try { const src = await loadPhoto(f); setCrop({ src, corners: detectCorners(src), index: null }); }
    catch { toast('Не вдалося обробити фото', true); }
    finally { setScanBusy(false); }
  }
  async function applyCrop(corners: Pt[]) {
    if (!crop) return;
    const { src, index } = crop;
    setCrop(null); setScanBusy(true);
    try {
      const pg = await cropToPage(src, corners);
      setScan((x) => {
        const arr = [...(x ?? [])];
        if (index === null) arr.push(pg); else { URL.revokeObjectURL(arr[index].preview); arr[index] = pg; }
        return arr;
      });
    } catch { toast('Не вдалося обробити фото', true); }
    finally { setScanBusy(false); }
  }
  async function saveScan() {
    if (!scan?.length) return;
    const d = new Date();
    const name = `Скан ${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()} ${d.toTimeString().slice(0, 5).replace(':', '-')}.pdf`;
    const pdf = pagesToPdf(scan);
    if (pdf.length > 15 * 1024 * 1024) { toast('Забагато сторінок: файл більший за 15 МБ', true); return; }
    if (await keep({ name, contentType: 'application/pdf', data: bytesToBase64(pdf) })) { scan.forEach((p) => URL.revokeObjectURL(p.preview)); setScan(null); }
  }
  /** Saved on the phone at once; goes to TALKO in the background. */
  async function keep(body: { name: string; contentType: string; data: string }) {
    setUploading(true);
    try { await FQ.add(tx.id, body); toast(navigator.onLine ? 'Збережено — надсилаю' : 'Збережено в телефоні — надішлю, коли з’явиться зв’язок'); return true; }
    catch { toast('Не вдалося зберегти файл у телефоні — мало місця?', true); return false; }
    finally { setUploading(false); }
  }
  /** Saved files are fetched in advance, so «Поділитися» opens the iPhone share sheet at once. */
  const blobs = useRef(new Map<number, Blob>());
  useEffect(() => {
    for (const f of files ?? []) if (!blobs.current.has(f.id)) {
      fetch('/api/talko/files/' + f.id + '/raw', { credentials: 'same-origin', headers: { 'X-Requested-With': 'groshi-ok' } })
        .then((r) => r.ok ? r.blob() : null).then((b) => { if (b) blobs.current.set(f.id, b); }).catch(() => {});
    }
  }, [files]);
  async function shareBlob(name: string, type: string, blob: Blob) {
    const file = new File([blob], name, { type });
    try {
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
      const u = URL.createObjectURL(blob); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60_000);
      toast('Цей браузер не вміє ділитися файлами — відкрив файл, поділіться з нього');
    } catch (e: any) { if (e?.name !== 'AbortError') toast('Не вдалося поділитися: ' + (e?.message ?? 'помилка'), true); }
  }
  async function shareSaved(f: TFile) {
    const b = blobs.current.get(f.id);
    if (b) { await shareBlob(f.name, f.contentType, b); return; }
    toast('Завантажую файл… натисніть «Поділитися» ще раз за секунду');
    try {
      const r = await fetch('/api/talko/files/' + f.id + '/raw', { credentials: 'same-origin', headers: { 'X-Requested-With': 'groshi-ok' } });
      if (!r.ok) throw new Error('файл недоступний');
      blobs.current.set(f.id, await r.blob());
    } catch (e: any) { toast('Не вдалося завантажити файл: ' + (e?.message ?? 'помилка'), true); }
  }
  function removeSaved(f: TFile) {
    setFiles((x) => (x ?? []).filter((y) => y.id !== f.id));
    enqueue({ id: SY.uid(), kind: 'filedel', txId: SY.realIdOf(tx.id), fileId: f.id, at: new Date().toISOString(), tries: 0 });
    toast('Файл видалено');
  }
  /** Up to MAX_FILES photos, files and scans per operation; several can be picked at once. */
  const attached = (files?.length ?? 0) + queued.length;
  const room = Math.max(0, MAX_FILES - attached);
  async function addFiles(list: FileList | null) {
    const picked = Array.from(list ?? []);
    if (fileRef.current) fileRef.current.value = '';
    if (!picked.length) return;
    const take = picked.slice(0, room);
    if (picked.length > take.length) toast(`Можна до ${MAX_FILES} файлів — додаю ${take.length}`, true);
    if (!take.length) return;
    setUploading(true);
    let ok = 0;
    for (const f of take) {
      try { await FQ.add(tx.id, await fileToUpload(f)); ok++; }
      catch (e: any) { toast(`${f.name || 'Файл'} не додано: ` + (e?.message ?? 'помилка'), true); }
    }
    setUploading(false);
    if (ok) toast((ok > 1 ? `Додано ${ok} файлів` : 'Збережено') + (navigator.onLine ? ' — надсилаю' : ' в телефоні — надішлю, коли з’явиться зв’язок'));
  }
  const cats = categories.filter((c) => c.type === tx.type && (shownCat(c) || c.id === tx.categoryId));
  const mine = mainCategories(categories, tx.type);
  const mineIds = new Set(mine.map((c) => c.id));
  // like «Деньги ОК»: a folder (Сім'я, Дім…) opens to show its categories; a category is picked with one tap
  // hidden ones (Відрядження) don't make a folder: «ПВ-5» stays a plain pick (Юрій, 14.12)
  const kids = (id: string) => cats.filter((c) => c.parentId === id && shownCat(c));
  const catTree = mine.filter((c) => shownCat(c) && !(c.parentId && mineIds.has(c.parentId) && kids(c.parentId).length)).flatMap((c) => {
    const k = kids(c.id);
    // a folder that is also a category of its own (ПВ-5…) can be picked inside it too
    const self = /пв-?\s*\d/i.test(c.name) ? [{ id: c.id, label: c.name, parent: c.id }] : [];
    return k.length ? [{ id: c.id, label: c.name, folder: true }, ...self, ...k.map((x) => ({ id: x.id, label: x.name, parent: c.id }))] : [{ id: c.id, label: c.name }];
  });
  if (mode === 'account') return <ListPicker title="Рахунок" value={tx.accountId} onClose={() => setMode(null)}
    items={accounts.map((a) => ({ id: a.id, label: a.name, sub: money(a.balance, a.currency) }))} onPick={moveAccount} />;
  void catTree;
  // 19.12 Юрій: the category picker looks like the «Витрати» grid — icons, the most used on top, «Всі статті» for the rest
  if (mode === 'category') return <CatGridPicker type={tx.type} value={tx.categoryId ?? ''} onClose={() => setMode(null)}
    onPick={(id) => { setMode(null); if (id !== tx.categoryId) edit({ categoryId: id }, { categoryName: categories.find((c) => c.id === id)?.name }); }} />;
  const comment = cleanComment(tx.comment, tx.categoryName, acc?.name);
  // the saved text is remembered here: the list may show it a moment later or with line breaks folded, and the ✓ must not stay (Юрій, 15.12)
  const norm = (x: string) => x.replace(/\s+/g, ' ').trim();
  const noteDirty = norm(note) !== norm(savedNote ?? comment);
  const saveNote = () => { if (noteDirty) { saveComment(note); setSavedNote(note); noteRef.current?.blur(); toast('Коментар збережено'); } };
  const close = () => { saveNote(); onClose(); };
  const row =(label: string, value: React.ReactNode, onClick?: () => void) => (
    <button className="m-erow" onClick={onClick} disabled={!onClick}><span>{label}</span><span className="m-eval">{value} {onClick && '›'}</span></button>
  );
  return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={close} aria-label="Назад">‹</button><b>Редагування</b><span /></div>
      <div className="m-histbody">
        <div className="m-egroup">
          {row('Рахунок', acc?.name ?? '—', () => setMode('account'))}
          {row('Стаття', tx.categoryName ?? '—', () => setMode('category'))}
          {row('Сума', <b className={exp ? 'c-expense' : 'c-income'}>{money(tx.amount, tx.currency)}</b>, () => { setVal(tx.amount); setMode('amount'); })}
          {/* Date and time open the phone's own picker straight away: one confirmation, saved on pick (05.12) */}
          <label className="m-erow m-epick"><span>Дата</span><span className="m-eval">{fmtDayLong(tx.localDate)} ›</span>
            <input type="date" value={tx.localDate} max={todayISO()} onChange={(e) => { const v = e.target.value; if (v && v !== tx.localDate) edit({ date: v }); }} /></label>
          <label className="m-erow m-epick"><span>Час</span><span className="m-eval">{tx.time ?? '—'} ›</span>
            <input type="time" defaultValue={tx.time ?? new Date().toTimeString().slice(0, 5)} onBlur={(e) => applyTime(e.target.value)} /></label>
        </div>
        {/* the comment is open right away, above the file and delete buttons */}
        <div className="m-egroup m-enote">
          <div className="m-enote-label">Коментар</div>
          <div className="m-micwrap">
            <textarea ref={noteRef} className="input" rows={3} placeholder="Коментар — надиктуйте або напишіть" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
            <MicButton value={note} onChange={(v) => setNote(v.slice(0, 500))} />
          </div>
          {noteDirty && (
            <div className="m-modal-btns">
              <button onClick={() => setNote(savedNote ?? comment)} aria-label="Скасувати зміни">✕</button>
              <button className="ok" onClick={saveNote} aria-label="Зберегти коментар">✓</button>
            </div>
          )}
        </div>
        {pending && <div className="m-day">⟳ Ще зберігається — зміни підуть услід</div>}
        <div className="m-egroup">
          {(files ?? []).filter((f) => !outbox.some((o) => o.kind === 'filedel' && o.fileId === f.id)).map((f) => (
            <SwipeDel key={f.id} onDelete={() => removeSaved(f)}>
            <div className="m-efile">
              <a className="m-efile-open" href={f.url} target="_blank" rel="noreferrer">
                {f.contentType.startsWith('image/') ? <img src={f.url} alt="" /> : <span className="m-edoc">📄</span>}
                <span className="ellipsis">{f.name}</span>
              </a>
              <button className="m-efile-share" onClick={() => shareSaved(f)} aria-label="Поділитися">{ShareIcon}</button>
            </div>
            </SwipeDel>
          ))}
          {queued.map((f) => (
            <SwipeDel key={f.id} onDelete={() => { FQ.remove(f.id); toast('Файл видалено'); }}>
            <div className="m-efile">
              <button className="m-efile-open" onClick={() => window.open(FQ.previewUrl(f), '_blank')}>
                {f.contentType.startsWith('image/') ? <img src={'data:' + f.contentType + ';base64,' + f.data} alt="" /> : <span className="m-edoc">📄</span>}
                <span className="m-efile-name"><span className="ellipsis">{f.name}</span>{f.error && <small className="m-efile-err">{f.error}</small>}</span>
              </button>
              {f.error
                ? <button className="m-efile-st err" onClick={() => FQ.retry(f.id)} title={f.error}>⚠ ще раз</button>
                : <span className="m-efile-st">⟳</span>}
              <button className="m-efile-share" onClick={() => shareBlob(f.name, f.contentType, b64ToBlob(f.data, f.contentType))} aria-label="Поділитися">{ShareIcon}</button>
            </div>
            </SwipeDel>
          ))}
          {lost.map((f) => (
            <div className="m-efile" key={'lost' + f.id}>
              <button className="m-efile-open" onClick={() => window.open(FQ.previewUrl(f), '_blank')}>
                {f.contentType.startsWith('image/') ? <img src={'data:' + f.contentType + ';base64,' + f.data} alt="" /> : <span className="m-edoc">📄</span>}
                <span className="m-efile-name"><span className="ellipsis">{f.name}</span><small>Скан від {new Date(f.at).toLocaleDateString('uk-UA')}, загубився від свого запису. Це від цього запису?</small></span>
              </button>
              <button className="m-efile-st" onClick={() => { FQ.relink(f.id, tx.id); toast('Документ прикріплено'); }}>📎 Сюди</button>
            </div>
          ))}
          {room > 0 ? <>
            <button className="m-erow m-eadd" disabled={uploading} onClick={() => fileRef.current?.click()}>{uploading ? 'Завантажую…' : `📷 Додати фото або файли (ще ${room} з ${MAX_FILES})`}</button>
            <button className="m-erow m-eadd" disabled={uploading} onClick={() => { setScan([]); setTimeout(() => camRef.current?.click(), 50); }}>📄 Сканувати документ</button>
          </> : <div className="m-erow m-eadd" style={{ opacity: 0.7 }}>Додано {MAX_FILES} з {MAX_FILES} — більше не можна</div>}
          <input ref={fileRef} type="file" multiple accept="image/*,application/pdf,.pdf,.heic,.doc,.docx,.xls,.xlsx" hidden onChange={(e) => addFiles(e.target.files)} />
        </div>
        <div className="m-egroup">
          {askDelete
            ? <div className="m-edel"><span>Видалити {money(tx.amount, tx.currency)}?</span><button onClick={() => setAskDelete(false)}>Ні</button>
                <button className="danger" onClick={() => { enqueue({ id: SY.uid(), kind: 'delete', txId: tx.id, at: new Date().toISOString(), tries: 0, item: tx }); toast('Видалено'); onClose(); }}>Так, видалити</button></div>
            : <button className="m-erow m-edanger" onClick={() => setAskDelete(true)}>{exp ? 'Видалити витрату…' : 'Видалити дохід…'}</button>}
        </div>
      </div>
      <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => addScanPage(e.target.files?.[0])} />
      {scan && (
        <div className="m-hist">
          <div className="m-picker-top"><button onClick={() => { scan.forEach((p) => URL.revokeObjectURL(p.preview)); setScan(null); }} aria-label="Скасувати">‹</button><b>Скан · {scan.length} стор.</b><span /></div>
          <div className="m-histbody m-scan">
            {scan.map((p, i) => (
              <div key={p.preview} className="m-scanpage">
                <img src={p.preview} alt={'Сторінка ' + (i + 1)} onClick={() => setCrop({ src: p.src, corners: p.corners, index: i })} />
                <button onClick={() => { URL.revokeObjectURL(p.preview); setScan((x) => (x ?? []).filter((_, k) => k !== i)); }} aria-label="Прибрати сторінку">✕</button>
                <span>{i + 1}</span>
              </div>
            ))}
            {scan.length > 0 && !scanBusy && <div className="empty" style={{ padding: 4 }}>Натисніть на сторінку, щоб обрізати ще раз</div>}
            {!scan.length && !scanBusy && <div className="empty">Сфотографуйте документ — сторінка стане чорно-білою, як скан.</div>}
            {scanBusy && <div className="empty">Обробляю сторінку…</div>}
          </div>
          <div className="m-scanbtns">
            <button onClick={() => camRef.current?.click()} disabled={scanBusy}>📷 {scan.length ? 'Ще сторінка' : 'Сфотографувати'}</button>
            <button className="ok" disabled={!scan.length || scanBusy || uploading} onClick={saveScan}>{uploading ? 'Зберігаю…' : 'Готово — зберегти PDF'}</button>
          </div>
        </div>
      )}
      {crop && <CropEditor src={crop.src} corners={crop.corners} onCancel={() => setCrop(null)} onDone={applyCrop}
        onRetake={crop.index === null ? () => { setCrop(null); setTimeout(() => camRef.current?.click(), 50); } : undefined} />}
      {mode && (
        <div className="m-modal" onClick={() => setMode(null)}>
          <div className="m-modal-box" onClick={(e) => e.stopPropagation()}>
            {mode === 'amount' && <input autoFocus className="input num" inputMode="decimal" value={val} onChange={(e) => setVal(e.target.value.replace(/[^\d.,]/g, ''))} style={{ fontSize: 24 }} />}
            {mode === 'date' && <input autoFocus className="input" type="date" value={val} max={todayISO()} onChange={(e) => setVal(e.target.value)} />}
            {mode === 'time' && <input autoFocus className="input" type="time" value={val} onChange={(e) => setVal(e.target.value)} />}
            <div className="m-modal-btns">
              <button onClick={() => setMode(null)} aria-label="Скасувати">✕</button>
              <button className="ok" onClick={save} aria-label="Зберегти">✓</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
const fmtDayLong = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString('uk-UA', { day: 'numeric', month: 'long', ...(y !== new Date().getFullYear() ? { year: 'numeric' } : {}) }); };

// ---------- history (like «Деньги ОК»: month / year, by account, by category) ----------

type Period = { kind: 'month'; ym: string } | { kind: 'year'; y: string } | { kind: 'all' };
const periodRange = (p: Period): [string, string] => {
  if (p.kind === 'all') return ['0000-01-01', '9999-12-31'];
  if (p.kind === 'year') return [`${p.y}-01-01`, `${p.y}-12-31`];
  const [y, m] = p.ym.split('-').map(Number);
  return [`${p.ym}-01`, `${p.ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`];
};
const periodName = (p: Period) => {
  if (p.kind === 'all') return 'Уся історія';
  if (p.kind === 'year') return `${p.y} рік`;
  const [y, m] = p.ym.split('-').map(Number);
  const s = new Date(y, m - 1, 1).toLocaleDateString('uk-UA', { month: 'long' });
  return `${s.charAt(0).toUpperCase() + s.slice(1)} ${y}`;
};

function ListPicker({ title, items, value, onPick, onClose }: { title: string; items: Array<{ id: string; label: string; sub?: string; folder?: boolean; parent?: string }>; value: string; onPick: (id: string) => void; onClose: () => void }) {
  // items with a parent sit inside a folder: tapping the folder opens or closes it (the folder holding the current choice starts open)
  const nested = items.some((x) => x.parent);
  const [open, setOpen] = useState<Set<string>>(() => new Set(items.filter((x) => x.id === value && x.parent).map((x) => x.parent!)));
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  if (nested) return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={onClose} aria-label="Назад">‹</button><b>{title}</b><span /></div>
      <div className="list acc-list m-histbody">
        {items.filter((x) => !x.parent || open.has(x.parent)).map((x) => (
          <div key={x.id + (x.parent ?? '') + (x.folder ? 'f' : '')} className="item" onClick={() => { if (x.folder) { toggle(x.id); return; } onPick(x.id); onClose(); }}>
            <div className="main"><div className="t1" style={x.parent ? { paddingLeft: 22 } : undefined}>{x.folder && <span style={{ color: '#d63ad6' }}>📁 </span>}{x.label}</div></div>
            <div className="amt num c-balance">{x.folder ? (open.has(x.id) ? '⌄' : '›') : ''}{x.id === value && !x.folder && <span className="m-check"> ✓</span>}</div>
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={onClose} aria-label="Назад">‹</button><b>{title}</b><span /></div>
      <div className="list acc-list m-histbody">
        {items.map((x) => (
          <div key={x.id} className="item" onClick={() => { onPick(x.id); onClose(); }}>
            <div className="main"><div className="t1" style={x.folder ? { fontWeight: 700 } : undefined}>{x.label}</div></div>
            <div className="amt num c-balance">{x.sub ?? ''}{x.id === value && <span className="m-check"> ✓</span>}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** `only` = opened for one category or account; `all` = its entries of all years (from the archive). */
function THistory({ type, onClose, only }: { type: 'income' | 'expense'; onClose: () => void; only?: { categoryId?: string; accountId?: string; all?: boolean } }) {
  // like «Деньги ОК»: the filters slide away while scrolling down the history and come back when scrolling up
  const { accounts, allAccounts, categories, version, enqueue, outbox, firstDay } = useTalko();
  const sk = `hist.${type}${only ? '.' + (only.categoryId ?? only.accountId) : ''}`;
  // 21.12 Юрій: pull to refresh must keep the chosen period, account and category
  const [period, setPeriod] = useSticky<Period>(`${sk}.period`, only?.all ? { kind: 'all' } : { kind: 'month', ym: todayISO().slice(0, 7) });
  const [accountId, setAccountId] = useSticky(`${sk}.account`, only?.accountId ?? '');
  const [categoryId, setCategoryId] = useSticky(`${sk}.category`, only?.categoryId ?? '');
  const [q, setQ] = useSticky(`${sk}.q`, '');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(false);
  const [pick, setPick] = useState<null | 'period' | 'account' | 'category'>(null);
  const [openTx, setOpenTx] = useState<TTx | null>(null);
  useEffect(() => { const h = setTimeout(() => setQuery(q.trim()), 400); return () => clearTimeout(h); }, [q]);
  // a search looks through the whole history, not only the chosen month/year (16.12: «Самчики» in «2025 рік» found nothing)
  const [pFrom, pTo] = periodRange(period);
  const from = query ? '0000-01-01' : pFrom, to = query ? '9999-12-31' : pTo;
  const key = `gok.hist.${type}.${from}.${to}.${accountId}.${categoryId}.${query}`;
  // the phone's memory is small (5 MB) and the queue of unsent entries lives there too: only recent, short lists are kept in it
  const keepList = (l: TTx[]) => { if (to >= isoDay(-62) && !query && l.length <= 400) writeCache(key, l); else try { localStorage.removeItem(key); } catch { /* ignore */ } };
  const [items, setItems] = useState<TTx[] | null>(() => readCache<TTx[] | null>(key, null));
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let alive = true;
    setItems(readCache<TTx[] | null>(key, null)); setLoading(true);
    get('/talko/transactions' + qs({ from: query || period.kind === 'all' ? undefined : from, to: query || period.kind === 'all' ? undefined : to, type, accountId: accountId || undefined, categoryId: categoryId || undefined, q: query || undefined, max: 20000 }))
      .then((r) => { if (!alive) return; setItems(r.items ?? []); keepList(r.items ?? []); })
      .catch(() => { /* offline: keep the cached list */ })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [key, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const deleting = new Set<string>(outbox.flatMap((o) => o.kind === 'delete' ? [o.txId] : []));
  const edits = outbox.filter((o): o is Extract<Op, { kind: 'edit' }> => o.kind === 'edit');
  const acc = allAccounts.find((a) => a.id === accountId);
  const cat = categories.find((c) => c.id === categoryId);
  // entries that live on the phone (queued, or not yet seen in TALKO's list) are in the history too
  const catNames = cat ? new Set(subtree(categories, cat.id).map((c) => c.name)) : null;
  const local = [...outbox.flatMap((o) => o.kind === 'add' ? [{ ...o.item, id: o.tmpId }] : []), ...SY.unconfirmed()]
    .filter((x) => x.type === type && x.localDate >= from && x.localDate <= to && (!accountId || x.accountId === accountId) && (!catNames || catNames.has(x.categoryName ?? ''))
      && (!query || `${x.comment ?? ''} ${x.categoryName ?? ''}`.toLowerCase().includes(query.toLowerCase())));
  const seenIds = new Set<string>(); // a year can hold thousands of rows: one pass, not a search per row
  const shown = [...local, ...(items ?? [])].filter((x) => { if (deleting.has(x.id) || seenIds.has(x.id)) return false; seenIds.add(x.id); return true; })
    .map((x) => edits.filter((o) => o.txId === x.id).reduce((a, o) => applyEdit(a, o), x))
    .sort((a, b) => String(b.localDate).localeCompare(String(a.localDate)) || String(b.time ?? '').localeCompare(String(a.time ?? '')));
  const total = sumByCurrency(shown) || money('0', acc?.currency ?? 'UAH');
  // months back to the start of last year, then whole years
  const now = new Date();
  const [fy, fm] = (firstDay ?? '').split('-').map(Number);
  const monthsBack = fy ? (now.getFullYear() - fy) * 12 + now.getMonth() + 1 - fm + 1 : 0;
  const months: Period[] = Array.from({ length: Math.max(24, monthsBack) }, (_, i) => { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); return { kind: 'month' as const, ym: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }; });
  const years: Period[] = Array.from({ length: Math.max(3, fy ? now.getFullYear() - fy + 1 : 0) }, (_, i) => i).map((i) => ({ kind: 'year' as const, y: String(now.getFullYear() - i) }));
  const pid = (p: Period) => p.kind === 'all' ? 'all' : p.kind === 'year' ? 'y' + p.y : 'm' + p.ym;
  const cats = categories.filter((c) => c.type === type && shownCat(c));
  const ordered = cats.filter((c) => !c.parentId || !cats.some((x) => x.id === c.parentId)).flatMap((p) => [p, ...cats.filter((c) => c.parentId === p.id)]);
  if (pick === 'period') return <ListPicker title="Період" value={pid(period)} onClose={() => setPick(null)}
    items={[...years.map((p) => ({ id: pid(p), label: periodName(p), folder: true })), ...months.map((p) => ({ id: pid(p), label: periodName(p) }))]}
    onPick={(id) => setPeriod(id.startsWith('y') ? { kind: 'year', y: id.slice(1) } : { kind: 'month', ym: id.slice(1) })} />;
  if (pick === 'account') return <ListPicker title="Рахунок" value={accountId} onClose={() => setPick(null)}
    items={[{ id: '', label: 'Усі рахунки' }, ...accounts.map((a) => ({ id: a.id, label: a.name, sub: money(a.balance, a.currency) })), ...allAccounts.filter((a) => a.archived).map((a) => ({ id: a.id, label: a.name, sub: 'архів' }))]} onPick={setAccountId} />;
  // 21.12 Юрій: the history's «Стаття» filter looks like the «Витрати» grid (icons, most used), not a list
  if (pick === 'category') return <CatGridPicker type={type} value={categoryId} filter onClose={() => setPick(null)} onPick={(id) => { setCategoryId(id); setPick(null); }} />;
  return (
    <div className="m-hist">
      <div className="m-picker-top">
        <button onClick={onClose} aria-label="Назад">‹</button><b>Історія</b>
        <button onClick={() => { setSearch(!search); if (search) setQ(''); }} aria-label="Пошук" style={{ fontSize: 20 }}>🔍</button>
      </div>
      {search && <input className="input" autoFocus type="search" placeholder="Пошук: отримувач, коментар" value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 8 }} />}
      {openTx && <TEditTx tx={shown.find((x) => x.id === openTx.id) ?? openTx} onClose={() => setOpenTx(null)} />}
      {/* the filters scroll away with the list (Юрій, 07.12: hiding them on scroll resized the list and it jerked) */}
      <div className="m-histbody" style={{ ['--sumh' as any]: acc ? '52px' : '28px' }}>
        <div className="m-histtop">
        <button className="m-accrow" onClick={() => setPick('period')}><span>{query ? 'Уся історія (пошук)' : periodName(period)}</span><span>›</span></button>
        <div className="m-histfilters">
          <button className="m-accrow" onClick={() => setPick('account')}><span className="ellipsis">{acc?.name ?? 'Усі рахунки'}</span><span className="num c-balance">{acc ? money(acc.balance, acc.currency) : ''} ›</span></button>
          <button className="m-accrow" onClick={() => setPick('category')}><span className="ellipsis">{cat?.name ?? 'Усі статті'}</span><span>›</span></button>
        </div>
        </div>
        {/* 19.12 Юрій: the chosen account's balance stays in sight while scrolling */}
        <div className={'m-day m-histsum' + (acc ? ' two' : '')}>
          {acc && <div>Залишок {acc.name}: <span className="num c-balance">{money(acc.balance, acc.currency)}</span></div>}
          <div>{type === 'expense' ? 'Витрачено' : 'Отримано'} {query ? 'за весь час' : 'за період'}: <b className="num">{total}</b>{loading && ' · оновлюю…'}</div>
        </div>
        {items === null && loading ? <div className="empty">Завантаження…</div> : (
          <TxList key={key} items={shown} onSelect={(id) => { const it = shown.find((x) => x.id === id); if (it) setOpenTx(it); }}
            onDelete={async (i) => { enqueue({ id: SY.uid(), kind: 'delete', txId: i.id, at: new Date().toISOString(), tries: 0, item: i }); }} />
        )}
      </div>
    </div>
  );
}

function TFeed() {
  const { t } = useT();
  const { version } = useTalko();
  const [q, setQ] = useState('');
  const [from, setFrom] = useState(todayISO().slice(0, 8) + '01');
  const [to, setTo] = useState(todayISO());
  const [query, setQuery] = useState('');
  useEffect(() => { const h = setTimeout(() => setQuery(q), 400); return () => clearTimeout(h); }, [q]);
  const r = useAsyncT(() => get('/talko/transactions' + qs({ from, to, q: query })), [from, to, query, version], `gok.feed.${from}.${to}.${query}`);
  return (
    <>
      <div className="topbar"><h1>{t.feed}</h1></div>
      <input className="input" type="search" placeholder={t.search} value={q} onChange={(e) => setQ(e.target.value)} />
      {/* 29.12 Юрій: a dash between the two dates; the row never wider than the search field */}
      <div className="m-range">
        <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label={t.from} />
        <span className="m-range-dash">—</span>
        <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label={t.to} />
      </div>
      {r.error && <div className="error" style={{ marginTop: 8 }}>{r.error}</div>}
      {r.loading && !r.data && <div className="empty">…</div>}
      {r.data && <TxList items={r.data.items} />}
    </>
  );
}

// ---------- reports ----------

/** A category and everything inside it, at any depth (folders inside folders too). */
function subtree(cats: TCategory[], id: string): TCategory[] {
  const out: TCategory[] = []; const seen = new Set<string>(); const todo = [id];
  while (todo.length) { const x = todo.pop()!; if (seen.has(x)) continue; seen.add(x); const c = cats.find((k) => k.id === x); if (c) out.push(c); todo.push(...cats.filter((k) => k.parentId === x).map((k) => k.id)); }
  return out;
}
/** Report slices: every operation counts in its top folder (Юрій 19.12 «по всім папкам»); inside a folder — its direct items. The «Особисті …» root is no folder. */
function groupReport(rows: { id: string; name: string; total: string; count: number }[], cats: TCategory[], inside: string | null) {
  const byId = new Map(cats.map((c) => [c.id, c]));
  const isRoot = (c: TCategory | undefined) => !c || (!c.parentId && /особист/i.test(c.name)) || /^(exp|inc)_/.test(c.id);
  const slot = (id: string): string | null => {
    let c = byId.get(id); if (!c) return inside ? null : id;
    const path: string[] = [];
    for (let i = 0; c && !isRoot(c) && i < 20; i++) { path.unshift(c.id); c = c.parentId ? byId.get(c.parentId) : undefined; }
    if (!path.length) return inside ? null : id;
    if (!inside) return path[0];
    const at = path.indexOf(inside); return at >= 0 && at < path.length - 1 ? path[at + 1] : at === path.length - 1 ? id : null;
  };
  const g = new Map<string, { id: string; name: string; cents: number; count: number }>();
  for (const r of rows) {
    const k = slot(r.id); if (k === null) continue;
    const e = g.get(k) ?? { id: k, name: byId.get(k)?.name ?? r.name, cents: 0, count: 0 };
    e.cents += Math.round(Number(r.total) * 100); e.count += r.count; g.set(k, e);
  }
  const total = [...g.values()].reduce((s, x) => s + x.cents, 0);
  return [...g.values()].sort((a, b) => b.cents - a.cents).map((x) => ({ id: x.id, name: x.name, total: (x.cents / 100).toFixed(2), count: x.count, percent: total ? Math.round((x.cents * 10000) / total) / 100 : 0, folder: x.id !== '—' && cats.some((k) => k.parentId === x.id) }));
}

/** Category picker as an icon grid, like the «Витрати» screen: «Всі статті» first, then the most used categories; «Всі статті» shows every category, folders open over the grid. */
function CatGridPicker({ type, value, onPick, onClose, filter }: { type: 'income' | 'expense'; value: string; onPick: (id: string) => void; onClose: () => void; filter?: boolean }) {
  const { categories } = useTalko();
  const [all, setAll] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const own = categories.filter((c) => c.type === type && (shownCat(c) || (c.id === value && !c.archived)));
  const isRoot = (c: TCategory) => !c.parentId && /особист/i.test(c.name);
  const isFolder = (c: TCategory) => !isRoot(c) && !/пв-?\s*\d/i.test(c.name) && own.some((k) => k.parentId === c.id);
  const folderSet = new Set(own.filter(isFolder).map((c) => c.id));
  const used = useMemo(() => {
    const leaves = own.filter((c) => !isRoot(c) && !isFolder(c));
    const u = leaves.map((c, i) => ({ c, i, s: US.scoreC(c.id) })).filter((x) => x.s > 0).sort((p, q) => q.s - p.s || p.i - q.i).map((x) => x.c);
    const list = u.length ? u : leaves;
    const cur = own.find((c) => c.id === value);
    return cur && !list.some((c) => c.id === cur.id) && !isFolder(cur) ? [cur, ...list] : list;
  }, [categories, type]); // eslint-disable-line react-hooks/exhaustive-deps
  const top = own.filter((c) => !isRoot(c) && !(c.parentId && folderSet.has(c.parentId)));
  const kids = folder ? own.filter((c) => c.parentId === folder) : [];
  const archive = categories.filter((c) => c.type === type && c.archived);
  const tile = (c: TCategory) => {
    const f = folderSet.has(c.id);
    const on = c.id === value || (f && own.some((k) => k.parentId === c.id && k.id === value));
    return (
      <button key={c.id} className="m-cat" onClick={() => (f ? setFolder(c.id) : onPick(c.id))} style={on ? { background: 'var(--surface-2, #2c2c2e)', borderRadius: 14 } : undefined}>
        <span className="ic"><CatEmoji name={c.name} type={type} folder={f} size={44} /></span>
        <span className="lbl">{c.name.replace(/^Витрати\s+/i, '')}</span>
      </button>
    );
  };
  return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={() => (all ? setAll(false) : onClose())} aria-label="Назад">‹</button><b>{all ? 'Всі статті' : 'Стаття'}</b><span /></div>
      <div className="m-histbody">
        <div className="m-cats" style={{ position: 'relative' }}>
          {!all && <button className="m-cat" onClick={() => setAll(true)}><span className="ic"><svg viewBox="0 0 448 512" width={40} height={40} fill="#a3437f"><path d="M64 32C28.7 32 0 60.7 0 96V416c0 35.3 28.7 64 64 64H384c35.3 0 64-28.7 64-64V96c0-35.3-28.7-64-64-64H64zm48 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16zm0 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16zm0 96h224c8.8 0 16 7.2 16 16s-7.2 16-16 16H112c-8.8 0-16-7.2-16-16s7.2-16 16-16z" /></svg></span><span className="lbl">Всі статті</span></button>}
          {filter && all && (
            <button className="m-cat" onClick={() => onPick('')} style={!value ? { background: 'var(--surface-2, #2c2c2e)', borderRadius: 14 } : undefined}>
              <span className="ic" style={{ fontSize: 34 }}>✓</span><span className="lbl">Без фільтра</span>
            </button>
          )}
          {(all ? top : used).map(tile)}
        </div>
        {filter && all && archive.length > 0 && <><div className="m-archhead">Архів</div><div className="m-cats">{archive.map(tile)}</div></>}
        {folder && (
          <div className="m-fold-ov" onClick={() => setFolder(null)}>
            <div className="m-fold" onClick={(e) => e.stopPropagation()}>
              <div className="m-fold-h">{categories.find((c) => c.id === folder)?.name}</div>
              <div className="m-cats">
                {filter && (
                  <button className="m-cat" onClick={() => onPick(folder)} style={value === folder ? { background: 'var(--surface-2, #2c2c2e)', borderRadius: 14 } : undefined}>
                    <span className="ic"><CatEmoji name={categories.find((c) => c.id === folder)?.name ?? ''} type={type} folder size={44} /></span><span className="lbl">Уся папка</span>
                  </button>
                )}
                {kids.map(tile)}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** 02.01.2027 Юрій: «Звіт» and «Графік» like «Деньги ОК» — any period since the first entry, chosen accounts and categories. */
type RepUnit = 'day' | 'month' | 'year';
const UK_MONTHS = ['січень', 'лютий', 'березень', 'квітень', 'травень', 'червень', 'липень', 'серпень', 'вересень', 'жовтень', 'листопад', 'грудень'];
const UK_MONTHS_SHORT = ['січ', 'лют', 'бер', 'кві', 'тра', 'чер', 'лип', 'сер', 'вер', 'жов', 'лис', 'гру'];
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const dayAdd = (iso: string, n: number) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoOf(d); };
function periodOf(unit: RepUnit, date: string): [string, string] {
  const [y, m] = date.split('-').map(Number);
  if (unit === 'day') return [date, date];
  if (unit === 'month') return [`${date.slice(0, 7)}-01`, isoOf(new Date(Date.UTC(y, m, 0)))];
  return [`${y}-01-01`, `${y}-12-31`];
}
function shiftDate(unit: RepUnit, date: string, n: number) {
  if (unit === 'day') return dayAdd(date, n);
  const [y, m] = date.split('-').map(Number);
  return unit === 'month' ? isoOf(new Date(Date.UTC(y, m - 1 + n, 1))) : `${y + n}-01-01`;
}
function periodLabel(unit: RepUnit, date: string) {
  const [y, m, d] = date.split('-').map(Number);
  if (unit === 'year') return String(y);
  if (unit === 'month') return `${UK_MONTHS[m - 1][0].toUpperCase()}${UK_MONTHS[m - 1].slice(1)} ${y}`;
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('uk-UA', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** Several accounts at once (none ticked = all), like «Деньги ОК»: «Вибрати всі» / «Зняти позначки», then OK. */
function AccountsMulti({ value, onDone, onClose }: { value: string[]; onDone: (ids: string[]) => void; onClose: () => void }) {
  const { allAccounts } = useTalko();
  const [sel, setSel] = useState<Set<string>>(() => new Set(value.length ? value : allAccounts.map((a) => a.id)));
  const flip = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <div className="m-hist">
      <div className="m-multi-top"><button onClick={onClose}>Скасувати</button><b>Рахунки</b><button onClick={() => { const all = allAccounts.every((a) => sel.has(a.id)); onDone(all || !sel.size ? [] : [...sel]); onClose(); }}>OK</button></div>
      <div className="m-multi-all"><button onClick={() => setSel(new Set(allAccounts.map((a) => a.id)))}>Вибрати всі</button><button onClick={() => setSel(new Set())}>Зняти позначки</button></div>
      <div className="list acc-list m-histbody">
        {allAccounts.map((a) => (
          <div key={a.id} className="item" onClick={() => flip(a.id)}>
            <div className="main"><div className="t1">{a.name}{a.archived ? ' (архів)' : ''}</div></div>
            <div className="amt num c-balance">{money(a.balance, a.currency)}{sel.has(a.id) ? <span className="m-check"> ✓</span> : <span className="m-check" style={{ opacity: 0 }}> ✓</span>}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Several categories at once as the icon grid (a folder counts with everything inside it); none ticked = all. */
function CatsMulti({ type, value, onDone, onClose }: { type: 'income' | 'expense'; value: string[]; onDone: (ids: string[]) => void; onClose: () => void }) {
  const { categories } = useTalko();
  const own = categories.filter((c) => c.type === type && shownCat(c));
  const isRoot = (c: TCategory) => !c.parentId && /особист/i.test(c.name);
  const roots = new Set(own.filter(isRoot).map((c) => c.id));
  const top = own.filter((c) => !isRoot(c) && (!c.parentId || roots.has(c.parentId) || !own.some((k) => k.id === c.parentId)));
  const [sel, setSel] = useState<Set<string>>(() => new Set(value));
  const flip = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <div className="m-hist">
      <div className="m-multi-top"><button onClick={onClose}>Скасувати</button><b>Статті</b><button onClick={() => { onDone(sel.size === top.length ? [] : [...sel]); onClose(); }}>OK</button></div>
      <div className="m-multi-all"><button onClick={() => setSel(new Set(top.map((c) => c.id)))}>Вибрати всі</button><button onClick={() => setSel(new Set())}>Зняти позначки</button></div>
      <div className="m-histbody">
        <div className="m-cats">
          {top.map((c) => (
            <button key={c.id} className="m-cat" onClick={() => flip(c.id)} style={{ position: 'relative' }}>
              <span className="ic"><CatEmoji name={c.name} type={type} folder={own.some((k) => k.parentId === c.id)} size={44} /></span>
              {sel.has(c.id) && <span className="m-tick">✓</span>}
              <span className="lbl">{c.name.replace(/^Витрати\s+/i, '')}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** «Всього витрачено», the pie and the list of categories with their share, like «Деньги ОК». Folders open inside. */
function StatsBody({ data, kind }: { data: any; kind: 'expense' | 'income' }) {
  const { categories } = useTalko();
  const [inside, setInside] = useState<string | null>(null);
  useEffect(() => setInside(null), [data?.from, data?.to, kind]);
  if (!data) return <div className="empty">…</div>;
  const slices = groupReport(data.byCategory, categories, inside);
  const insideCat = inside ? categories.find((c) => c.id === inside) : null;
  const upTo = insideCat?.parentId && !/особист/i.test(categories.find((c) => c.id === insideCat.parentId)?.name ?? 'особист') ? insideCat.parentId : null;
  const sum = slices.reduce((s, x) => s + Math.round(Number(x.total) * 100), 0) / 100;
  if (!slices.length) return <div className="empty" style={{ padding: '60px 0' }}>Для вибраних рахунків операцій немає</div>;
  const maxPct = Math.max(...slices.map((s) => s.percent), 1);
  const color = kind === 'expense' ? 'var(--expense)' : 'var(--income)';
  const cur: string = data.currency ?? 'UAH';
  const fmtR = (x: any) => Number(x.rate).toFixed(2).replace('.', ',') + (x.source === 'app' ? ' (ваші обміни)' : ' (НБУ)');
  const yrs: any[] = (data.yearRates ?? []).filter((y: any) => y.USD || y.EUR);
  const rateNote = !yrs.length ? null : yrs.length === 1
    ? `Середній курс ${yrs[0].year} року: ${[yrs[0].USD && `$ ${fmtR(yrs[0].USD)}`, yrs[0].EUR && `€ ${fmtR(yrs[0].EUR)}`].filter(Boolean).join(' · ')}`
    : 'Валюта перерахована за середнім курсом кожного року: ваші обміни, а якщо їх не було, НБУ';
  return (
    <>
      <div className="rep-total" style={{ color }}>{kind === 'expense' ? 'Всього витрачено' : 'Всього отримано'}: <span className="num">{money(sum.toFixed(2), cur)}</span></div>
      {rateNote && <div className="faint" style={{ textAlign: 'center', fontSize: 13, margin: '-8px 0 12px' }}>{rateNote}</div>}
      {data.skipped > 0 && <div className="faint" style={{ textAlign: 'center', fontSize: 13, margin: '-6px 0 12px' }}>Без курсу поки не пораховано операцій: {data.skipped}</div>}
      {insideCat && <button className="rep-back" onClick={() => setInside(upTo)}>‹ {insideCat.name}</button>}
      <PieChart slices={slices.map((s, i) => ({ key: s.id, label: s.name.replace(/^Витрати\s+/i, ''), value: Number(s.total), color: PIE_COLORS[i % PIE_COLORS.length] }))} />
      <div className="rep-list">
        {slices.map((s, i) => (
          <div key={s.id} className="rep-row" onClick={s.folder ? () => setInside(s.id) : undefined}>
            <div className="rep-bar"><span style={{ width: `${Math.max(1, (s.percent / maxPct) * 82)}%`, background: PIE_COLORS[i % PIE_COLORS.length] }} /><b>{Math.round(s.percent)}%</b></div>
            <div className="rep-name">
              <span className="ic"><CatEmoji name={s.name} type={kind} folder={s.folder} size={26} /></span>
              <span className="grow ellipsis">{s.name.replace(/^Витрати\s+/i, '')}{s.folder ? ' ›' : ''}</span>
              <span className="num" style={{ color }}>{money(s.total, cur)}</span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function TReports() {
  const { version, firstDay, allAccounts } = useTalko();
  const [view, setView] = useSticky<'report' | 'chart'>('rep.view', 'report');
  const [kind, setKind] = useSticky<'expense' | 'income'>('rep.kind', 'expense');
  const [accs, setAccs] = useSticky<string[]>('rep.accs', []);
  const [cats, setCats] = useSticky<string[]>('rep.cats', []);
  const [cur, setCur] = useSticky<'UAH' | 'USD' | 'EUR'>('rep.cur', 'UAH');
  const [pick, setPick] = useState<null | 'accs' | 'cats' | 'year'>(null);
  // categories belong to one kind: switching Витрати ↔ Доходи starts from «Усі статті»
  const kindSeen = useRef(kind);
  useEffect(() => { if (kindSeen.current !== kind) { kindSeen.current = kind; setCats([]); } }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const accLabel = !accs.length ? 'Усі рахунки' : accs.length <= 2 ? accs.map((id) => allAccounts.find((a) => a.id === id)?.name ?? '?').join(', ') : `Рахунків: ${accs.length}`;
  const accBtn = <button className="rep-filter" onClick={() => setPick('accs')}><span className="ellipsis">{accLabel}</span><span className="faint">›</span></button>;
  const kindSeg = (
    <div className="seg" style={{ marginBottom: 10 }}>
      <button className={kind === 'expense' ? 'on c-expense' : ''} onClick={() => setKind('expense')}>Витрати</button>
      <button className={kind === 'income' ? 'on c-income' : ''} onClick={() => setKind('income')}>Доходи</button>
    </div>
  );
  const pickers = pick === 'accs' ? <AccountsMulti value={accs} onDone={setAccs} onClose={() => setPick(null)} />
    : pick === 'cats' ? <CatsMulti type={kind} value={cats} onDone={setCats} onClose={() => setPick(null)} /> : null;
  const catBtn = <button className="rep-filter" onClick={() => setPick('cats')}><span className="ellipsis">{!cats.length ? 'Усі статті' : cats.length === 1 ? '1 стаття' : `Статей: ${cats.length}`}</span><span className="faint">›</span></button>;
  const switcher = (
    <div className="seg" style={{ marginBottom: 10 }}>
      <button className={view === 'report' ? 'on' : ''} onClick={() => setView('report')}>Звіт</button>
      <button className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')}>Графік</button>
    </div>
  );
  return (
    <>
      {pickers}
      {switcher}
      {kindSeg}
      <div className="seg" style={{ marginBottom: 10 }}>
        {(['UAH', 'USD', 'EUR'] as const).map((c) => <button key={c} className={cur === c ? 'on' : ''} onClick={() => setCur(c)}>{c === 'UAH' ? '₴ гривні' : c === 'USD' ? '$ долари' : '€ євро'}</button>)}
      </div>
      {view === 'report'
        ? <RepReport kind={kind} cur={cur} accs={accs} cats={cats} accBtn={accBtn} catBtn={catBtn} version={version} firstDay={firstDay} />
        : <RepChart kind={kind} cur={cur} accs={accs} cats={cats} accBtn={accBtn} catBtn={catBtn} version={version} firstDay={firstDay} />}
    </>
  );
}

/** 02.01.2027 Юрій: several years / months / days ticked at once, or a period «від — до». */
type RepMulti = { unit: RepUnit; keys?: string[]; from?: string; to?: string } | null;
const keyDate = (unit: RepUnit, k: string) => (unit === 'year' ? `${k}-01-01` : unit === 'month' ? `${k}-01` : k);
const keyOf = (unit: RepUnit, d: string) => (unit === 'year' ? d.slice(0, 4) : unit === 'month' ? d.slice(0, 7) : d);
function keyLabel(unit: RepUnit, k: string, short = false) {
  if (unit === 'year') return k;
  if (unit === 'month') { const m = Number(k.slice(5, 7)); return `${short ? UK_MONTHS_SHORT[m - 1] : UK_MONTHS[m - 1]} ${k.slice(0, 4)}`; }
  return `${k.slice(8, 10)}.${k.slice(5, 7)}.${k.slice(0, 4)}`;
}
function multiRanges(m: NonNullable<RepMulti>): [string, string][] {
  if (m.keys?.length) return [...m.keys].sort().map((k) => periodOf(m.unit, keyDate(m.unit, k)));
  if (m.from && m.to) { const a = m.from <= m.to ? m.from : m.to, b = m.from <= m.to ? m.to : m.from; return [[periodOf(m.unit, keyDate(m.unit, a))[0], periodOf(m.unit, keyDate(m.unit, b))[1]]]; }
  return [];
}
function multiLabel(m: NonNullable<RepMulti>) {
  if (m.keys?.length) { const k = [...m.keys].sort(); return k.length <= 3 ? k.map((x) => keyLabel(m.unit, x, true)).join(', ') : `Вибрано: ${k.length} (${keyLabel(m.unit, k[0], true)} … ${keyLabel(m.unit, k[k.length - 1], true)})`; }
  const a = m.from! <= m.to! ? m.from! : m.to!, b = m.from! <= m.to! ? m.to! : m.from!;
  return `${keyLabel(m.unit, a, true)} — ${keyLabel(m.unit, b, true)}`;
}

function PeriodsPicker({ unit, firstDay, value, current, onDone, onClose }: { unit: RepUnit; firstDay: string | null | undefined; value: RepMulti; current: string; onDone: (m: RepMulti | string) => void; onClose: () => void }) {
  const today = todayISO();
  const first = firstDay && firstDay < today ? firstDay : dayAdd(today, -365);
  const all = useMemo(() => {
    const out: string[] = [];
    if (unit === 'year') for (let y = Number(today.slice(0, 4)); y >= Number(first.slice(0, 4)); y--) out.push(String(y));
    else if (unit === 'month') for (let d = `${today.slice(0, 7)}-01`; d.slice(0, 7) >= first.slice(0, 7); d = shiftDate('month', d, -1)) out.push(d.slice(0, 7));
    else for (let i = 0; i < 92; i++) out.push(dayAdd(today, -i));
    return out;
  }, [unit, first, today]);
  const [sel, setSel] = useState<Set<string>>(() => new Set(value?.unit === unit && value.keys ? value.keys : [keyOf(unit, current)]));
  const [from, setFrom] = useState(value?.unit === unit && value.from ? value.from : keyOf(unit, current));
  const [to, setTo] = useState(value?.unit === unit && value.to ? value.to : keyOf(unit, current));
  const flip = (k: string) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const inp = (v: string, set: (x: string) => void) => unit === 'year'
    ? <select className="rep-inp" value={v} onChange={(e) => set(e.target.value)}>{all.map((y) => <option key={y} value={y}>{y}</option>)}</select>
    : <input className="rep-inp" type={unit === 'month' ? 'month' : 'date'} value={v} min={unit === 'month' ? first.slice(0, 7) : first} max={unit === 'month' ? today.slice(0, 7) : today} onChange={(e) => e.target.value && set(e.target.value)} />;
  const okTicks = () => { const k = [...sel]; if (!k.length) return; onDone(k.length === 1 ? keyDate(unit, k[0]) : { unit, keys: k }); onClose(); };
  return (
    <div className="m-hist">
      <div className="m-multi-top"><button onClick={onClose}>Скасувати</button><b>{unit === 'year' ? 'Роки' : unit === 'month' ? 'Місяці' : 'Дні'}</b><button onClick={okTicks}>OK</button></div>
      <div className="m-histbody">
        <div className="rep-range">
          <div className="faint" style={{ fontSize: 14 }}>Період від — до</div>
          <div className="rep-range-row">{inp(from, setFrom)}<span>—</span>{inp(to, setTo)}</div>
          <button className="rep-range-go" onClick={() => { onDone(from === to ? keyDate(unit, from) : { unit, from, to }); onClose(); }}>Показати цей період</button>
        </div>
        <div className="faint" style={{ fontSize: 14, margin: '14px 4px 6px' }}>Або позначте галочками{unit === 'day' ? ' (останні 3 місяці)' : ''} і натисніть OK</div>
        <div className="m-multi-all"><button onClick={() => setSel(new Set(all))}>Вибрати всі</button><button onClick={() => setSel(new Set())}>Зняти позначки</button></div>
        <div className="list acc-list">
          {all.map((k) => (
            <div key={k} className="item" onClick={() => flip(k)}>
              <div className="main"><div className="t1">{unit === 'month' ? keyLabel('month', k).replace(/^./, (c) => c.toUpperCase()) : unit === 'day' ? periodLabel('day', k) : k}</div></div>
              <div className="amt"><span className="m-check" style={{ opacity: sel.has(k) ? 1 : 0 }}>✓</span></div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RepReport({ kind, cur, accs, cats, accBtn, catBtn, version, firstDay }: { kind: 'expense' | 'income'; cur: string; accs: string[]; cats: string[]; accBtn: React.ReactNode; catBtn: React.ReactNode; version: number; firstDay: string | null | undefined }) {
  const [unit, setUnit] = useSticky<RepUnit>('rep.unit2', 'month');
  const [date, setDate] = useSticky('rep.date', todayISO());
  const [multi, setMulti] = useSticky<RepMulti>('rep.multi', null);
  const [pick, setPick] = useState(false);
  const m = multi && multi.unit === unit ? multi : null;
  const ranges = m ? multiRanges(m) : [];
  const [from, to] = ranges.length ? [ranges[0][0], ranges[ranges.length - 1][1]] : periodOf(unit, date);
  const rq = m?.keys?.length ? ranges.map((x) => x.join(':')).join(',') : '';
  const r = useAsyncT(() => get('/talko/stats' + qs({ from, to, type: kind, unit: 'day', accounts: accs.join(','), cats: cats.join(','), cur, ranges: rq })),
    [from, to, rq, kind, accs.join(','), cats.join(','), cur, version], `gok.stats.${from}.${to}.${rq}.${kind}.${accs.join(',')}.${cats.join(',')}.${cur}`);
  if (pick) return <PeriodsPicker unit={unit} firstDay={firstDay} value={m} current={date} onClose={() => setPick(false)}
    onDone={(v) => { if (typeof v === 'string') { setDate(v); setMulti(null); } else setMulti(v); }} />;
  return (
    <>
      <div className="seg" style={{ marginBottom: 10 }}>
        {(['day', 'month', 'year'] as RepUnit[]).map((u) => <button key={u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)}>{u === 'day' ? 'День' : u === 'month' ? 'Місяць' : 'Рік'}</button>)}
      </div>
      <div className="rep-period">
        {m ? <button className="icon-btn" aria-label="Скинути" onClick={() => setMulti(null)}>✕</button>
          : <button className="icon-btn" onClick={() => setDate(shiftDate(unit, date, -1))}>{Icons.chevL}</button>}
        <span className="rep-period-lbl" onClick={() => setPick(true)}>{m ? multiLabel(m) : periodLabel(unit, date)} <span className="faint">⌄</span></span>
        {m ? <span style={{ width: 44 }} /> : <button className="icon-btn" onClick={() => setDate(shiftDate(unit, date, 1))}>{Icons.chevR}</button>}
      </div>
      <div className="rep-filters">{accBtn}{catBtn}</div>
      {r.error && <div className="error">{r.error}</div>}
      <StatsBody data={r.data} kind={kind} />
    </>
  );
}

function RepChart({ kind, cur, accs, cats, accBtn, catBtn, version, firstDay }: { kind: 'expense' | 'income'; cur: string; accs: string[]; cats: string[]; accBtn: React.ReactNode; catBtn: React.ReactNode; version: number; firstDay: string | null | undefined }) {
  const [unit, setUnit] = useSticky<RepUnit>('rep.cunit', 'day');
  const today = todayISO();
  const start = unit === 'day' ? dayAdd(today, -364) : unit === 'month' ? `${(firstDay ?? today).slice(0, 7)}-01` : `${(firstDay ?? today).slice(0, 4)}-01-01`;
  const filt = { accounts: accs.join(','), cats: cats.join(','), cur };
  const r = useAsyncT(() => get('/talko/stats' + qs({ from: start, to: today, type: kind, unit, ...filt })), [start, today, kind, unit, filt.accounts, filt.cats, cur, version], `gok.chart.${unit}.${kind}.${filt.accounts}.${filt.cats}.${cur}`);
  // every day / month / year of the range, the empty ones as 0
  const points = useMemo(() => {
    const by = new Map<string, number>((r.data?.buckets ?? []).map((b: any) => [b.key, Number(b.total)]));
    const out: TimePoint[] = [];
    if (unit === 'day') for (let d = start; d <= today; d = dayAdd(d, 1)) {
      const day = Number(d.slice(8)), m = Number(d.slice(5, 7));
      out.push({ key: d, value: by.get(d) ?? 0, tick: day === 1 || day % 5 === 0 ? String(day) : undefined, group: day === 1 ? `${UK_MONTHS[m - 1]} ${d.slice(0, 4)}` : undefined });
    } else if (unit === 'month') for (let d = start; d.slice(0, 7) <= today.slice(0, 7); d = shiftDate('month', d, 1)) {
      const m = Number(d.slice(5, 7));
      out.push({ key: d.slice(0, 7), value: by.get(d.slice(0, 7)) ?? 0, tick: UK_MONTHS_SHORT[m - 1], group: m === 1 ? d.slice(0, 4) : undefined });
    } else for (let y = Number(start.slice(0, 4)); y <= Number(today.slice(0, 4)); y++) out.push({ key: String(y), value: by.get(String(y)) ?? 0, tick: String(y) });
    return out;
  }, [r.data, unit, start, today]);
  const n = points.length;
  const defSel = (): [number, number] => [Math.max(0, n - (unit === 'day' ? 31 : unit === 'month' ? 12 : n)), n - 1];
  const [sel, setSel] = useState<[number, number]>(defSel);
  useEffect(() => { setSel(defSel()); }, [unit, n]); // eslint-disable-line react-hooks/exhaustive-deps
  const a = Math.min(Math.max(0, sel[0]), n - 1), b = Math.min(Math.max(a, sel[1]), n - 1);
  const keyFrom = (k: string) => (unit === 'day' ? k : unit === 'month' ? `${k}-01` : `${k}-01-01`);
  const keyTo = (k: string) => (unit === 'day' ? k : unit === 'month' ? periodOf('month', `${k}-01`)[1] : `${k}-12-31`);
  const iFrom = n ? keyFrom(points[a].key) : today, iTo = n ? keyTo(points[b].key) : today;
  const pie = useAsyncT(() => get('/talko/stats' + qs({ from: iFrom, to: iTo, type: kind, unit: 'year', ...filt })), [iFrom, iTo, kind, filt.accounts, filt.cats, cur, version], `gok.chartpie.${iFrom}.${iTo}.${kind}.${filt.accounts}.${filt.cats}.${cur}`);
  const lbl = (k: string) => (unit === 'day' ? periodLabel('day', k) : unit === 'month' ? periodLabel('month', `${k}-01`) : k);
  return (
    <>
      <div className="seg" style={{ marginBottom: 10 }}>
        {(['day', 'month', 'year'] as RepUnit[]).map((u) => <button key={u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)}>{u === 'day' ? 'Дні' : u === 'month' ? 'Місяці' : 'Роки'}</button>)}
      </div>
      <div className="rep-filters">{accBtn}{catBtn}</div>
      {r.error && <div className="error">{r.error}</div>}
      {n > 0 && <>
        <TimeChart points={points} kind={unit === 'day' ? 'line' : 'bars'} sel={[a, b]} slot={unit === 'day' ? 14 : unit === 'month' ? 30 : 48} />
        <div className="rep-sliders">
          <label><span style={{ color: '#efa85a' }}>▍</span> Від: {lbl(points[a].key)}
            <input type="range" min={0} max={n - 1} value={a} onChange={(e) => { const v = Number(e.target.value); setSel([v, Math.max(v, b)]); }} style={{ accentColor: '#efa85a' }} /></label>
          <label><span style={{ color: '#5b5be8' }}>▍</span> До: {lbl(points[b].key)}
            <input type="range" min={0} max={n - 1} value={b} onChange={(e) => { const v = Number(e.target.value); setSel([Math.min(a, v), v]); }} style={{ accentColor: '#5b5be8' }} /></label>
        </div>
        <div className="faint" style={{ fontSize: 13, margin: '4px 4px 12px' }}>Графік гортається пальцем вліво-вправо. Повзунки задають період для кругової діаграми нижче.</div>
      </>}
      <StatsBody data={pie.data} kind={kind} />
    </>
  );
}

// ---------- dictation ----------

/**
 * Speech recognition that does not stop at the first pause (Юрій, 06.12: «не все розпізнає»).
 * iOS ends a recognition session after a short silence and cuts the phrase: here a new session starts
 * by itself and the text keeps growing until the user taps stop or stays silent for a few seconds.
 * Several variants are asked for; `pick` chooses the one that best fits known names (categories, accounts).
 */
function startDictation(lang: string, h: { onText: (t: string) => void; onEnd: () => void; onError?: (e: string) => void; pick?: (alts: string[]) => string; silenceMs?: number }) {
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  let stopped = false, committed = '', session = '', rec: any = null, silence = 0, restarts = 0;
  const started = Date.now();
  const emit = () => h.onText((committed + ' ' + session).replace(/\s+/g, ' ').trim());
  const finish = () => { if (stopped) return; stopped = true; window.clearTimeout(silence); try { rec?.stop(); } catch { /* */ } };
  // iOS: continuous recognition repeats words (each result holds the whole phrase again) — there one phrase per session,
  // the restart below keeps listening (23.12 «погано працює мікрофон … коментарі»)
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  SND.micSession(true);
  const armSilence = () => { window.clearTimeout(silence); silence = window.setTimeout(finish, h.silenceMs ?? 3500); };
  const begin = () => {
    rec = new SR();
    rec.lang = lang === 'en' ? 'en-US' : 'uk-UA'; rec.interimResults = true; rec.continuous = !ios; rec.maxAlternatives = 5;
    session = '';
    rec.onresult = (e: any) => {
      const parts = Array.from(e.results).map((r: any) => { const alts = Array.from(r).map((a: any) => String(a.transcript ?? '').trim()).filter(Boolean); return h.pick && alts.length > 1 ? h.pick(alts) : alts[0] ?? ''; });
      // a result that already contains the text before it (WebKit) replaces it instead of repeating it
      session = parts.reduce((acc: string, p: string) => { const a = acc.toLowerCase(), q = p.toLowerCase(); return !acc ? p : q.startsWith(a) ? p : a.endsWith(q) ? acc : acc + ' ' + p; }, '');
      emit(); armSilence();
    };
    rec.onerror = (e: any) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { stopped = true; h.onError?.(e.error); } else if (e.error !== 'no-speech' && e.error !== 'aborted') h.onError?.(e.error); };
    rec.onend = () => {
      committed = (committed + ' ' + session).trim(); session = '';
      if (!stopped && restarts < 20 && Date.now() - started < 90_000) { restarts++; try { begin(); return; } catch { /* fall through */ } }
      stopped = true; window.clearTimeout(silence); SND.micSession(false); h.onEnd();
    };
    rec.start();
  };
  begin(); armSilence();
  window.clearTimeout(silence); silence = window.setTimeout(finish, 8000); // nothing said at all → stop after 8 s
  return { stop: finish, abort: () => { stopped = true; window.clearTimeout(silence); SND.micSession(false); try { rec?.abort(); } catch { /* */ } } };
}
/** Of several heard variants, the one with most words that match the user's categories / accounts (and numbers). */
function bestAlt(names: string[]) {
  const known = new Set(names.flatMap((n) => n.toLowerCase().split(/[^\p{L}\d]+/u)).filter((w) => w.length > 2));
  return (alts: string[]) => {
    let best = alts[0], score = -1;
    alts.forEach((a, i) => {
      const words = a.toLowerCase().split(/[^\p{L}\d]+/u);
      const sc = words.filter((w) => known.has(w)).length * 2 + (/\d/.test(a) ? 1 : 0) - i * 0.1;
      if (sc > score) { score = sc; best = a; }
    });
    return best;
  };
}

/** 🎤 next to a comment field: tap and speak, the words are added to the text (Ukrainian). */
function MicButton({ value, onChange, auto }: { value: string; onChange: (v: string) => void; auto?: boolean }) {
  const { lang } = useT();
  const { toast } = useTalko();
  const [on, setOn] = useState(false);
  const rec = useRef<any>(null);
  const base = useRef('');
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  function start() {
    if (!SR) { toast('Диктування тут недоступне — натисніть 🎤 на клавіатурі телефона'); return; }
    try {
      base.current = value.trim();
      rec.current = startDictation(lang, {
        onText: (said) => { const txt = (base.current ? base.current + ' ' : '') + said; onChange(txt.charAt(0).toUpperCase() + txt.slice(1)); },
        onEnd: () => setOn(false),
        onError: (e) => { setOn(false); if (e === 'not-allowed' || e === 'service-not-allowed') toast('Дозвольте мікрофон для застосунку в налаштуваннях', true); },
      });
      setOn(true);
    } catch { setOn(false); }
  }
  const stop = () => { try { rec.current?.stop(); } catch { /* */ } setOn(false); };
  useEffect(() => { if (auto && SR) start(); return () => { try { rec.current?.abort(); } catch { /* */ } }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <button type="button" className={'m-mic' + (on ? ' on' : '')} onClick={on ? stop : start} aria-label={on ? 'Зупинити диктування' : 'Надиктувати'}>
      {Icons.mic}
    </button>
  );
}

// ---------- voice ----------

function TVoice({ defaultType, onClose, onDraft }: { defaultType: 'income' | 'expense'; onClose: () => void; onDraft?: (d: Draft) => boolean }) {
  const { t, lang } = useT();
  const { accounts, categories } = useTalko();
  const [text, setText] = useState('');
  const [listening, setListening] = useState(false);
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<any>(null);
  const [transfer, setTransfer] = useState<any>(null);
  const recRef = useRef<any>(null);
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  const say = (s: string) => { if (!s || !('speechSynthesis' in window)) return; const u = new SpeechSynthesisUtterance(s); u.lang = lang === 'en' ? 'en-US' : 'uk-UA'; speechSynthesis.cancel(); speechSynthesis.speak(u); };
  async function run(phrase = text) {
    if (!phrase.trim()) return;
    try {
      // expenses, incomes and transfers are understood on the phone at once
      const local = interpretLearned(phrase, accounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency })), categories.filter((c) => !c.archived).map((c) => ({ id: c.id, name: c.name, type: c.type })), VM.learned(), { lang: lang === 'en' ? 'en' : 'uk', defaultType });
      if (local.intent === 'transaction') VM.dictated(phrase, { accountId: local.draft.accountId, categoryId: local.draft.categoryId, amount: local.draft.amount });
      if (local.intent === 'transaction' && onDraft && onDraft(local.draft)) { recRef.current?.abort?.(); onClose(); return; }
      if (local.intent === 'transaction') { setDraft(local.draft); return; }
      if (local.intent === 'transfer') { setTransfer({ fromAccountId: local.fromAccountId, toAccountId: local.toAccountId, amount: local.amount }); return; }
      const r = await post('/talko/voice', { text: phrase, defaultType });
      const c = r.command;
      if (c.intent === 'transaction') { setDraft(c.draft); say(c.draft.questions.join(' ')); return; }
      if (c.intent === 'transfer') { setTransfer({ fromAccountId: c.fromAccountId, toAccountId: c.toAccountId, amount: c.amount }); return; }
      setAnswer(r.answer || t.voiceHint); say(r.answer);
    } catch (e: any) { setError(e.message); }
  }
  function listen() {
    if (!SR) { setError(t.voiceUnsupported); return; }
    recRef.current = startDictation(lang, {
      onText: setText,
      onEnd: () => setListening(false),
      onError: (e) => { setListening(false); setError(e === 'not-allowed' || e === 'service-not-allowed' ? 'Дозвольте мікрофон для застосунку в налаштуваннях' : e); },
      pick: bestAlt([...accounts.map((a) => a.name), ...categories.filter((c) => !c.archived).map((c) => c.name), ...learnedWords(VM.learned())]),
    });
    setListening(true);
  }
  useEffect(() => { if (SR) listen(); return () => recRef.current?.abort?.(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (draft) return <TxSheet title={t.checkAndConfirm} type={draft.type ?? defaultType} amount={draft.amount ?? ''} accountId={draft.accountId ?? ''} categoryId={draft.categoryId ?? ''} comment={draft.comment} onClose={onClose} />;
  if (transfer) return <TTransfer draft={transfer} onClose={onClose} />;
  return (
    <Sheet title={t.voiceControl} onClose={onClose}>
      <div style={{ textAlign: 'center', margin: '8px 0 14px' }}>
        <button className={'fab-voice' + (listening ? ' on' : '')} style={{ position: 'static', width: 84, height: 84, margin: '0 auto' }} onClick={listening ? () => recRef.current?.stop() : listen}><span style={{ transform: 'scale(1.5)', display: 'grid' }}>{Icons.mic}</span></button>
      </div>
      {answer && <div className="answer">{answer}</div>}
      <textarea className="input" style={{ marginTop: 12 }} value={text} onChange={(e) => setText(e.target.value)} placeholder={t.voicePlaceholder} />
      <p className="faint">{t.voiceHint}</p>
      <ErrorBox error={error} />
      <div className="actions"><button className="btn primary" disabled={!text.trim()} onClick={() => run()}>{t.doIt}</button></div>
    </Sheet>
  );
}

// ---------- menu ----------

// ---------- «Статті»: categories with folders, like «Деньги ОК» (Юрій, 06.12) ----------

const STAR = { w: 576, h: 512, d: 'M316.9 18C311.6 7 300.4 0 288.1 0s-23.4 7-28.8 18L195 150.3 51.4 171.5c-12 1.8-22 10.2-25.7 21.7s-.7 24.2 7.9 32.7L137.8 329 113.2 474.7c-2 12 3 24.2 12.9 31.3s23 8 33.8 2.3l128.3-68.5 128.3 68.5c10.8 5.7 23.9 4.9 33.8-2.3s14.9-19.3 12.9-31.3L438.5 329 542.7 225.9c8.6-8.5 11.7-21.2 7.9-32.7s-13.7-19.9-25.7-21.7L381.2 150.3 316.9 18z' };

/** An archived category: its entries of all years, or back among the live ones. */
function TArchCat({ cat, type, onClose }: { cat?: TCategory; type: 'income' | 'expense'; onClose: () => void }) {
  const { enqueue, toast } = useTalko();
  const [hist, setHist] = useState(false);
  if (!cat) return null;
  if (hist) return <THistory type={type} only={{ categoryId: cat.id, all: true }} onClose={() => setHist(false)} />;
  return (
    <div className="m-hist m-catform">
      <div className="m-picker-top"><button onClick={onClose} aria-label="Назад">‹</button><b>{cat.name}</b><span /></div>
      <div className="m-cathint" style={{ margin: '4px 4px 12px' }}>Стаття в архіві: для нових записів її немає, а в історії та звітах за минулі роки вона є.</div>
      <div className="m-formgroup"><button className="m-frow" onClick={() => setHist(true)}><span>Усі записи статті</span><span className="m-fval"><i>›</i></span></button></div>
      <button className="m-deltr m-unarch" onClick={() => { enqueue({ id: SY.uid(), kind: 'catmove', catId: cat.id, archived: false, at: new Date().toISOString(), tries: 0 }); toast(`«${cat.name}» повернуто з архіву`); onClose(); }}>Повернути з архіву</button>
    </div>
  );
}

/** The grid of the «Статті» screen: loose categories and folders; a folder opens over the grid. */
function TCategories({ onClose, onPick, initialType }: { onClose: () => void; onPick?: (id: string) => void; initialType?: 'income' | 'expense' }) {
  const { categories, enqueue, toast } = useTalko();
  const [type, setType] = useState<'income' | 'expense'>(initialType ?? 'expense');
  const [editMode, setEditMode] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [form, setForm] = useState<null | { id?: string }>(null);
  const [join, setJoin] = useState<null | { a: string; b: string; name: string }>(null);
  const [drag, setDrag] = useState<null | { id: string; x: number; y: number }>(null);
  const hold = useRef<{ t: number; x: number; y: number; id: string } | null>(null);
  const dropAt = useRef(0);
  const shown = categories.filter(shownCat);
  const archive = categories.filter((c) => c.type === type && c.archived);
  const [arch, setArch] = useState<string | null>(null);
  const folders = folderIds(shown);
  const main = mainCategories(categories, type);
  const grid = main.filter((c) => (!c.parentId || !folders.has(c.parentId) || !main.some((m) => m.id === c.parentId)) && shownCat(c));
  const kids = folder ? shown.filter((c) => c.parentId === folder) : [];
  const root = personalRoot(categories, type);
  const isFolder = (c: TCategory) => folders.has(c.id) && !/пв-?\s*\d/i.test(c.name) && shown.some((k) => k.parentId === c.id);
  const byId = (id: string) => categories.find((c) => c.id === id);

  // dragging: hold a tile 0.6 s, then move it onto a folder (moves in) or onto another category (makes a folder)
  useEffect(() => {
    if (!drag) return;
    const move = (e: TouchEvent) => { e.preventDefault(); const t = e.touches[0]; if (t) setDrag((d) => (d ? { ...d, x: t.clientX, y: t.clientY } : d)); };
    const end = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      const src = byId(drag.id); setDrag(null); dropAt.current = Date.now();
      if (!t || !src) return;
      const el = document.elementFromPoint(t.clientX, t.clientY) as HTMLElement | null;
      const targetId = el?.closest('[data-cat]')?.getAttribute('data-cat') ?? null;
      const inPanel = !!el?.closest('.m-fold');
      if (!targetId) {
        // dropped outside the open folder: out of the folder
        if (folder && !inPanel && src.parentId === folder) { enqueue({ id: SY.uid(), kind: 'catmove', catId: src.id, parentId: root?.id ?? null, at: new Date().toISOString(), tries: 0 }); toast(`«${src.name}» — без папки`); }
        return;
      }
      if (targetId === src.id) return;
      const tgt = byId(targetId); if (!tgt) return;
      if (isFolder(src)) { toast('Папку не можна покласти в іншу папку', true); return; }
      if (isFolder(tgt)) { enqueue({ id: SY.uid(), kind: 'catmove', catId: src.id, parentId: tgt.id, at: new Date().toISOString(), tries: 0 }); toast(`«${src.name}» → папка «${tgt.name}»`); return; }
      setJoin({ a: tgt.id, b: src.id, name: '' });
    };
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', end); window.addEventListener('touchcancel', end);
    return () => { window.removeEventListener('touchmove', move); window.removeEventListener('touchend', end); window.removeEventListener('touchcancel', end); };
  }, [drag?.id, folder]); // eslint-disable-line react-hooks/exhaustive-deps

  const touchProps = (id: string) => editMode ? {
    onTouchStart: (e: React.TouchEvent) => {
      const t = e.touches[0]; if (!t) return;
      const h = { t: window.setTimeout(() => { navigator.vibrate?.(15); setDrag({ id, x: h.x, y: h.y }); hold.current = null; }, 600), x: t.clientX, y: t.clientY, id };
      hold.current = h;
    },
    onTouchMove: (e: React.TouchEvent) => {
      const h = hold.current, t = e.touches[0]; if (!h || !t) return;
      if (Math.abs(t.clientX - h.x) > 8 || Math.abs(t.clientY - h.y) > 8) { window.clearTimeout(h.t); hold.current = null; } else { h.x = t.clientX; h.y = t.clientY; }
    },
    onTouchEnd: () => { if (hold.current) { window.clearTimeout(hold.current.t); hold.current = null; } },
  } : {};

  function makeFolder() {
    if (!join || !join.name.trim()) return;
    const tmp = 'tmp-cat-' + SY.uid();
    rememberFolder(tmp);
    enqueue({ id: SY.uid(), kind: 'category', tmpCatId: tmp, at: new Date().toISOString(), tries: 0, body: { name: join.name.trim(), type, parentId: null } });
    for (const id of [join.a, join.b]) enqueue({ id: SY.uid(), kind: 'catmove', catId: id, parentId: tmp, at: new Date().toISOString(), tries: 0 });
    toast(`Папку «${join.name.trim()}» створено`); setJoin(null);
  }

  const tile = (c: TCategory) => (
    <button key={c.id} data-cat={c.id} className={'m-cat' + (drag?.id === c.id ? ' dragging' : '')} onContextMenu={(e) => e.preventDefault()} {...touchProps(c.id)}
      onClick={() => { if (drag || Date.now() - dropAt.current < 500) return; if (isFolder(c) && c.id !== folder) { setFolder(c.id); return; } if (onPick && !editMode) { onPick(c.id); return; } setForm({ id: c.id }); }}>
      <span className="ic"><CatEmoji name={c.name} type={type} folder={isFolder(c)} size={50} /></span>
      <span className={'lbl' + (editMode ? ' red' : '')}>{c.name.replace(/^Витрати\s+/i, '')}</span>
    </button>
  );
  const dragged = drag ? byId(drag.id) : null;
  if (arch) return <TArchCat cat={byId(arch)} type={type} onClose={() => setArch(null)} />;
  return (
    <div className="m-hist m-catscr">
      <div className="m-picker-top m-cattop">
        <button onClick={onClose} aria-label="Назад">‹</button>
        <b>Статті</b>
        <span className="m-catbtns">
          <button className={editMode ? 'on' : ''} onClick={() => setEditMode(!editMode)} aria-label="Змінити">✎</button>
          <button onClick={() => setForm({})} aria-label="Нова стаття">+</button>
        </span>
      </div>
      {!onPick && <div className="m-seg">
        <button className={type === 'expense' ? 'on' : ''} onClick={() => { setType('expense'); setFolder(null); }}>Витрати</button>
        <button className={type === 'income' ? 'on' : ''} onClick={() => { setType('income'); setFolder(null); }}>Доходи</button>
      </div>}
      <div className={'m-catgrid' + (editMode ? ' editing' : '')}>
        <div className="m-cats">{grid.map(tile)}</div>
        {!onPick && !editMode && archive.length > 0 && <>
          <div className="m-archhead">Архів</div>
          <div className="m-cats">{archive.map((c) => (
            <button key={c.id} className="m-cat" onClick={() => setArch(c.id)}>
              <span className="ic"><CatEmoji name={c.name} type={type} size={50} /></span><span className="lbl">{c.name}</span>
            </button>))}</div>
        </>}
      </div>
      {editMode && <div className="m-cathint">Статті можна об'єднувати в папки. Для цього натисніть на статтю, не відпускайте її 1 секунду й перетягніть на іншу статтю чи папку.</div>}
      {folder && (
        <div className="m-fold-ov" onClick={() => !drag && setFolder(null)}>
          <div className="m-fold" onClick={(e) => e.stopPropagation()}>
            <div className="m-fold-h" onClick={() => setForm({ id: folder })}>{byId(folder)?.name}</div>
            <div className="m-cats">{kids.map(tile)}</div>
            {editMode && <div className="m-cathint small">Щоб вийняти статтю з папки, перетягніть її за межі цього вікна.</div>}
          </div>
        </div>
      )}
      {drag && dragged && <div className="m-dragghost" style={{ left: drag.x, top: drag.y }}><CatEmoji name={dragged.name} type={type} folder={isFolder(dragged)} size={52} /></div>}
      {join && (
        <div className="m-fold-ov" onClick={() => setJoin(null)}>
          <div className="m-fold m-joinbox" onClick={(e) => e.stopPropagation()}>
            <div className="m-fold-h">Нова папка</div>
            <div className="faint" style={{ padding: '10px 14px 6px' }}>Покласти «{byId(join.a)?.name}» і «{byId(join.b)?.name}» в нову папку:</div>
            <div style={{ padding: '0 14px' }}><input className="input" autoFocus placeholder="Назва папки" value={join.name} maxLength={60} onChange={(e) => setJoin({ ...join, name: e.target.value })} /></div>
            <div className="m-joinbtns"><button onClick={() => setJoin(null)}>Скасувати</button><button disabled={!join.name.trim()} onClick={makeFolder}>Створити</button></div>
          </div>
        </div>
      )}
      {form && <TCatForm cat={form.id ? byId(form.id) ?? null : null} type={type} folderIn={form.id ? null : folder} onClose={() => setForm(null)} />}
    </div>
  );
}

/** New category or a change of one: name, icon, colour and folder — like «Новая статья» in «Деньги ОК». */
function TCatForm({ cat, type, folderIn, onClose }: { cat: TCategory | null; type: 'income' | 'expense'; folderIn: string | null; onClose: () => void }) {
  const { categories, enqueue, toast } = useTalko();
  const shown = categories.filter(shownCat);
  const folders = folderIds(shown);
  const root = personalRoot(categories, type);
  const own = shown.filter((c) => c.type === type);
  const folderList = own.filter((c) => folders.has(c.id) && c.id !== root?.id && !/^(exp|inc)_/.test(c.id) && !/пв-?\s*\d/i.test(c.name) && own.some((k) => k.parentId === c.id) && c.id !== cat?.id);
  const isFolder = !!cat && own.some((k) => k.parentId === cat.id);
  const startFolder = cat ? (cat.parentId && folderList.some((f) => f.id === cat.parentId) ? cat.parentId : '') : (folderIn ?? '');
  const [name, setName] = useState(cat?.name ?? '');
  const [icon, setIcon] = useState<null | { w: number; h: number; d: string; c: string; img?: undefined } | { img: string; w?: undefined; h?: undefined; d?: undefined; c?: undefined }>(null);
  const [color, setColor] = useState<string | null>(null);
  const [fold, setFold] = useState<string>(startFolder);
  const [page, setPage] = useState<null | 'icons' | 'colors'>(null);
  const hasLook = !!(cat && getLook(cat.name));
  // Юрій (06.12): a category with operations is never just deleted — he picks where they go first
  const [moveAsk, setMoveAsk] = useState<null | { count: number | null }>(null);
  const moveTargets = own.filter((c) => c.id !== cat?.id && !folders.has(c.id) && c.id !== root?.id && !/^(exp|inc)_/.test(c.id));
  async function startDelete() {
    if (!cat) return;
    let count: number | null = null;
    if (navigator.onLine && !cat.id.startsWith('tmp-')) {
      try { count = (await get('/talko/categories/' + encodeURIComponent(SY.realIdOf(cat.id)) + '/usage')).count ?? null; } catch { count = null; }
    } else if (cat.id.startsWith('tmp-')) count = 0;
    if (count === 0) {
      if (!confirm(`Видалити статтю «${cat.name}»?`)) return;
      finishDelete(undefined);
      return;
    }
    setMoveAsk({ count });
  }
  function finishDelete(moveTo: string | undefined) {
    if (!cat) return;
    enqueue({ id: SY.uid(), kind: 'catdel', catId: cat.id, name: cat.name, ...(moveTo ? { moveTo } : {}), at: new Date().toISOString(), tries: 0 });
    setLook(cat.name, null);
    toast(moveTo ? `Операції переносяться, статтю «${cat.name}» буде видалено` : `Статтю «${cat.name}» видалено`); onClose();
  }
  const curColor = color ?? (icon && !icon.img ? icon.c : undefined) ?? (cat ? lookColor(cat.name, type) : MAGENTA_STAR);
  const dup = name.trim() && categories.some((c) => c.type === type && (shownCat(c) || c.archived) && c.id !== cat?.id && c.name.toLowerCase().trim() === name.toLowerCase().trim());
  function save() {
    const nm = name.trim(); if (!nm || dup) return;
    const look = icon?.img ? { img: icon.img, w: undefined, h: undefined, d: undefined } : icon ? { w: icon.w, h: icon.h, d: icon.d, c: color ?? icon.c, img: undefined } : color ? { c: color } : null;
    if (!cat) {
      const tmp = 'tmp-cat-' + SY.uid();
      enqueue({ id: SY.uid(), kind: 'category', tmpCatId: tmp, at: new Date().toISOString(), tries: 0, body: { name: nm, type, parentId: fold || root?.id || null } });
      // a new category gets the icon it was given; without one — a star in its colour, like «Деньги ОК»
      setLook(nm, look?.d || look?.img ? look : { ...STAR, c: color ?? MAGENTA_STAR });
      toast(`Статтю «${nm}» додано`); onClose(); return;
    }
    const renamed = nm !== cat.name;
    if (renamed) renameLook(cat.name, nm);
    if (look) setLook(nm, look);
    const parentChanged = !isFolder && fold !== startFolder;
    if (renamed || parentChanged) enqueue({ id: SY.uid(), kind: 'catmove', catId: cat.id, ...(parentChanged ? { parentId: fold || root?.id || null } : {}), ...(renamed ? { name: nm } : {}), at: new Date().toISOString(), tries: 0 });
    toast('Збережено'); onClose();
  }
  const preview = icon?.img
    ? <img src={icon.img} alt="" width={30} height={30} style={{ objectFit: 'contain' }} />
    : icon
    ? <svg viewBox={viewBoxOf(icon.w!, icon.h!, icon.d!)} width={26} height={26} fill={curColor}><path d={icon.d} /></svg>
    : cat ? <span style={{ display: 'inline-block', width: 30, height: 30 }}><CatEmoji name={cat.name} type={type} folder={isFolder} size={30} color={color ?? undefined} /></span>
    : <svg viewBox={`0 0 ${STAR.w} ${STAR.h}`} width={26} height={26} fill={curColor}><path d={STAR.d} /></svg>;
  return (
    <div className="m-hist m-catform">
      <div className="m-picker-top m-edtop"><button onClick={onClose}>Скасувати</button><b>{cat ? (isFolder ? 'Папка' : 'Стаття') : 'Нова стаття'}</b><button disabled={!name.trim() || !!dup} onClick={save}>OK</button></div>
      <div className="m-formgroup">
        <label className="m-frow"><span>Назва</span><input value={name} maxLength={60} autoFocus={!cat} onChange={(e) => setName(e.target.value)} /></label>
        <button className="m-frow" onClick={() => setPage('icons')}><span>Іконка</span><span className="m-fval">{preview}<i>›</i></span></button>
        <button className="m-frow" onClick={() => setPage('colors')}><span>Колір</span><span className="m-fval"><svg viewBox={`0 0 ${STAR.w} ${STAR.h}`} width={24} height={24} fill={curColor}><path d={STAR.d} /></svg><i>›</i></span></button>
        {!isFolder && folderList.length > 0 && (
          <label className="m-frow"><span>Папка</span>
            <select value={fold} onChange={(e) => setFold(e.target.value)}>
              <option value="">Без папки</option>
              {folderList.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
        )}
      </div>
      {dup && <div className="error" style={{ margin: '8px 4px' }}>Стаття з такою назвою вже є (або лежить в архіві).</div>}
      {cat && hasLook && <button className="m-deltr" onClick={() => { if (confirm('Прибрати цей значок і повернути звичайний?')) { setLook(cat.name, null); toast('Значок прибрано'); onClose(); } }}>Видалити значок</button>}
      {cat && !isFolder && <button className="m-deltr m-unarch" onClick={() => {
        if (!confirm(`Перенести «${cat.name}» в архів? Для нових записів статті не буде, а в історії та звітах за минулі роки вона лишиться.`)) return;
        enqueue({ id: SY.uid(), kind: 'catmove', catId: cat.id, archived: true, at: new Date().toISOString(), tries: 0 }); toast(`«${cat.name}» в архіві`); onClose();
      }}>Перенести в архів</button>}
      {cat && !isFolder && <button className="m-deltr" onClick={startDelete}>Видалити статтю</button>}
      {cat && isFolder && <div className="m-cathint" style={{ margin: '12px 4px' }}>Щоб видалити папку, спершу витягніть з неї всі статті.</div>}
      {moveAsk && cat && (
        <div className="m-hist">
          <div className="m-picker-top"><button onClick={() => setMoveAsk(null)}>‹</button><b>Куди перенести?</b><span /></div>
          <div className="m-cathint" style={{ margin: '10px 12px' }}>
            {moveAsk.count === null
              ? `Немає зв'язку з сервером, тож не видно, чи є в статті «${cat.name}» операції. Якщо є, на яку статтю їх перенести перед видаленням?`
              : `У статті «${cat.name}» є операції (${moveAsk.count}). На яку статтю їх перенести перед видаленням?`}
          </div>
          <div className="m-iconlist">
            {moveTargets.map((c) => (
              <button key={c.id} className="item" onClick={() => { if (confirm(`Перенести операції на «${c.name}» і видалити «${cat.name}»?`)) { setMoveAsk(null); finishDelete(c.id); } }}>
                <span className="ic"><CatEmoji name={c.name} type={type} size={30} /></span><div className="main"><div className="t1">{c.name}</div></div>
              </button>
            ))}
          </div>
        </div>
      )}
      {page === 'icons' && <TIconPicker color={color} onClose={() => setPage(null)} onPick={(ic) => { setIcon(ic); setPage(null); }} />}
      {page === 'colors' && (
        <div className="m-hist">
          <div className="m-picker-top"><button onClick={() => setPage(null)}>‹</button><b>Кольори</b><span /></div>
          <div className="m-colors">
            {CAT_PALETTE.map((c) => <button key={c} className={c === curColor ? 'on' : ''} onClick={() => { setColor(c); setPage(null); }}><svg viewBox={`0 0 ${STAR.w} ${STAR.h}`} width={40} height={40} fill={c}><path d={STAR.d} /></svg></button>)}
          </div>
        </div>
      )}
    </div>
  );
}
const MAGENTA_STAR = '#a3437f';

/** Icon library by sections (Основні, Бізнес, Дім, Діти, Тварини…), loaded on first use and then kept for offline. */
function TIconPicker({ color, onClose, onPick }: { color: string | null; onClose: () => void; onPick: (ic: { w: number; h: number; d: string; c: string } | { img: string }) => void }) {
  // the picture is worked on here: background taken away from the edges, then a tap on any leftover patch takes it away too
  const [photo, setPhoto] = useState<null | { pw: PhotoWork | null; full: string; img: string; steps: number }>(null);
  const show = (pw: PhotoWork) => setPhoto({ pw, full: photoPreview(pw), img: photoIcon(pw), steps: pw.history.length });
  async function make(file: File) {
    setPhoto({ pw: null, full: '', img: '', steps: 0 });
    try { const pw = await loadPhotoWork(file); autoBackground(pw); show(pw); } catch { setPhoto(null); alert('Не вдалося відкрити фото'); }
  }
  const [lib, setLib] = useState<null | Array<{ name: string; icons: Array<{ k: string; w: number; h: number; d: string; c: string }> }>>(null);
  const [err, setErr] = useState(false);
  const [group, setGroup] = useState<number | null>(null);
  useEffect(() => { import('../iconLib').then((m) => setLib(m.ICON_GROUPS)).catch(() => setErr(true)); }, []);
  const g = group !== null && lib ? lib[group] : null;
  return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={() => (g ? setGroup(null) : onClose())}>‹</button><b>{g ? g.name : 'Іконки'}</b><span /></div>
      {!lib && <div className="faint" style={{ padding: 16, textAlign: 'center' }}>{err ? 'Іконки завантажаться, коли буде інтернет.' : 'Завантажую…'}</div>}
      {!g && (
        <label className="m-photobtn">📷 Своє фото чи зображення
          <input type="file" accept="image/*" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void make(f); }} />
        </label>
      )}
      {photo && (
        <div className="m-fold-ov" onClick={() => setPhoto(null)}>
          <div className="m-fold m-joinbox" onClick={(e) => e.stopPropagation()}>
            <div className="m-fold-h">Свій значок</div>
            {!photo.pw ? <div className="m-photoprev">Опрацьовую…</div> : <>
              <div className="faint" style={{ fontSize: 13, textAlign: 'center', margin: '0 0 6px' }}>Торкніться фону, який лишився, — він зникне</div>
              <img className="m-photowork" src={photo.full} alt="" onClick={(e) => { const r = (e.target as HTMLImageElement).getBoundingClientRect(); eraseAt(photo.pw!, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height); show(photo.pw!); }} />
              <div className="m-photoprev"><img src={photo.img} alt="" width={64} height={64} /><img src={photo.img} alt="" width={36} height={36} /></div>
              <div className="m-joinbtns"><button disabled={photo.steps === 0} onClick={() => { undoPhoto(photo.pw!); show(photo.pw!); }}>↶ Повернути</button></div>
            </>}
            <div className="m-joinbtns"><button onClick={() => setPhoto(null)}>Скасувати</button><button disabled={!photo.img} onClick={() => photo.img && onPick({ img: photo.img })}>Готово</button></div>
          </div>
        </div>
      )}
      {lib && !g && (
        <div className="m-iconlist">
          {lib.map((x, i) => <button key={x.name} onClick={() => setGroup(i)}><span>{x.name}</span><i>›</i></button>)}
        </div>
      )}
      {g && (
        <div className="m-icongrid">
          {g.icons.map((ic) => <button key={ic.k} onClick={() => onPick(ic)}><svg viewBox={viewBoxOf(ic.w, ic.h, ic.d)} width={30} height={30} fill={color ?? ic.c}><path d={ic.d} /></svg></button>)}
        </div>
      )}
    </div>
  );
}

function TMenu() {
  const { t } = useT();
  const [screen, setScreen] = useSticky<null | 'reports' | 'talko' | 'bank' | 'cats' | 'backup' | 'own' | 'sounds' | 'mirror' | 'old' | 'security'>('menu', null);
  const [companyName, setCompanyName] = useState('');
  useEffect(() => { get('/talko/status').then((s) => setCompanyName(s.companyName ?? '')).catch(() => {}); }, []);
  return (
    <>
      <div className="topbar">
        {screen && <button className="icon-btn" onClick={() => setScreen(null)} aria-label="back">{Icons.back}</button>}
        <h1>{screen === 'reports' ? t.reports : screen === 'talko' ? 'TALKO' : screen === 'bank' ? 'Банки' : screen === 'backup' ? 'Копії на Google Диск' : screen === 'sounds' ? 'Звуки' : screen === 'old' ? 'Історія з «Деньги ОК»' : screen === 'security' ? 'Захист' : screen === 'own' ? 'Власна база' : screen === 'mirror' ? 'Рахунки бізнесу в TALKO' : t.menu}</h1>
      </div>
      {!screen && (
        <>
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="faint">Гроші ОК</div>
            <b>{companyName}</b>
          </div>
          <div className="list">
            <button className="item" onClick={() => setScreen('cats')}><span className="ic">🗂️</span><div className="main"><div className="t1">Статті</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('reports')}><span className="ic">📊</span><div className="main"><div className="t1">{t.reports}</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('sounds')}><span className="ic">🔈</span><div className="main"><div className="t1">Звуки</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('own')}><span className="ic">🏠</span><div className="main"><div className="t1">Власна база (без TALKO)</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('mirror')}><span className="ic">🏢</span><div className="main"><div className="t1">ФОП, ПВ, Баня → TALKO</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('old')}><span className="ic">📚</span><div className="main"><div className="t1">Історія з «Деньги ОК»</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('backup')}><span className="ic">💾</span><div className="main"><div className="t1">Резервні копії на Google Диск</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('bank')}><span className="ic">🔔</span><div className="main"><div className="t1">Банки: Приват, Моно, Кредо</div></div>{Icons.chevR}</button>
            <button className="item" onClick={() => setScreen('security')}><span className="ic">🔐</span><div className="main"><div className="t1">Захист і пароль</div></div>{Icons.chevR}</button>
          </div>
          <button className="btn danger block" style={{ marginTop: 16 }} onClick={async () => { await post('/auth/logout'); try { localStorage.removeItem('gok.me'); } catch { /* ignore */ } location.reload(); }}>{t.logout}</button>
        </>
      )}
      {screen === 'cats' && <TCategories onClose={() => setScreen(null)} />}
      {screen === 'reports' && <TReports />}
      {screen === 'talko' && <TalkoConnect />}
      {screen === 'backup' && <TBackup />}
      {screen === 'own' && <TOwn />}
      {screen === 'old' && <TOldHistory />}
      {screen === 'mirror' && <TMirror />}
      {screen === 'sounds' && <TSounds />}
      {screen === 'security' && <TSecurity />}
      {screen === 'bank' && <>
        <div className="faint" style={{ margin: '0 4px 8px' }}><b>1. Автоматично:</b> сервер бачить нові сповіщення Привату й сам записує витрати.</div>
        <TBankTg />
        <div className="faint" style={{ margin: '16px 4px 8px' }}><b>2. Бот «Гроші ОК»:</b> пише вам, що записано, і дає кнопки статей для нових отримувачів. Йому також можна пересилати сповіщення вручну.</div>
        <TBankBot />
        <div className="faint" style={{ margin: '16px 4px 8px' }}><b>3. monobank:</b> покупки з картки Моно приходять самі, одразу після оплати.</div>
        <TMono />
        <div className="faint" style={{ margin: '16px 4px 8px' }}><b>4. Кредобанк:</b> безкоштовні SMS банку пересилає на сервер автоматизація «Команди» на iPhone.</div>
        <TKredo />
      </>}
    </>
  );
}

/** The history of «Деньги ОК» up to 16.11.2026 (Юрій, 23.12): choose the file → see what will be added → «Так, перенести». */
function TOldHistory() {
  const { toast, changedAll } = useTalko();
  const [st, setSt] = useState<{ operations: number; transfers: number } | null>(null);
  const [file, setFile] = useState<unknown>(null);
  const [plan, setPlan] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = () => get('/own/old-history').then(setSt).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const run = async (what: string, fn: () => Promise<void>) => { setBusy(what); setError(''); try { await fn(); } catch (e: any) { setError(e?.message ?? String(e)); } finally { setBusy(''); } };
  const n = (v: number) => v.toLocaleString('uk-UA');
  const choose = (f: File | undefined) => f && run('Перевіряю файл…', async () => {
    setPlan(null); setFile(null);
    let j: unknown; try { j = JSON.parse(await f.text()); } catch { throw new Error('Це не файл історії «Деньги ОК»'); }
    setPlan(await post('/own/old-history/check', j)); setFile(j);
  });
  const apply = () => run('Переношу…', async () => { const r = await post('/own/old-history', file); setPlan(null); setFile(null); toast(`Перенесено: ${n(r.operations)} операцій, ${n(r.transfers)} переказів`); await load(); await changedAll(); });
  const undo = () => { if (confirm('Прибрати всю історію, перенесену з «Деньги ОК»? Записи, зроблені в застосунку, і залишки не зміняться.')) run('Прибираю…', async () => { await del('/own/old-history'); toast('Історію прибрано'); await load(); await changedAll(); }); };
  const has = !!st && st.operations + st.transfers > 0;
  return (
    <div>
      <div className="card" style={{ marginBottom: 12 }}>
        {has
          ? <><b style={{ color: '#30d158' }}>✅ Історію перенесено</b><div className="faint" style={{ marginTop: 6 }}>Операцій: {n(st!.operations)}, переказів: {n(st!.transfers)}. Старі роки — в «Історії» (Період), старі перекази — в «Рахунки» → «Архів».</div></>
          : <div className="faint">Додає все, що було в «Деньги ОК» до 17 листопада 2026 року. Записи, зроблені в «Гроші ОК», їхні коментарі, фото й файли, а також теперішні залишки не змінюються.</div>}
      </div>
      {!has && !plan && <label className="btn primary block" style={{ textAlign: 'center' }}>{busy || 'Обрати файл історії'}
        <input type="file" accept=".json,application/json" disabled={!!busy} style={{ display: 'none' }} onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} /></label>}
      {error && <div className="error" style={{ marginTop: 10 }}>{error}</div>}
      {plan && <div className="card">
        <b>Буде додано</b>
        <div style={{ marginTop: 6 }}>Операцій: {n(plan.operations)}<br />Переказів: {n(plan.transfers)}</div>
        <div className="faint" style={{ marginTop: 6 }}>{Object.entries(plan.years as Record<string, number>).map(([y, c]) => `${y}: ${n(c)}`).join(' · ')}</div>
        {plan.created.length > 0 && <div className="faint" style={{ marginTop: 6 }}>Нові рахунки із залишком 0: {plan.created.join(', ')}</div>}
        {plan.twins > 0 && <div className="faint" style={{ marginTop: 6 }}>Уже є в застосунку, не додаються: {n(plan.twins)}</div>}
        <div style={{ marginTop: 6, color: '#30d158' }}>✅ Залишки на всіх рахунках не зміняться</div>
        <button className="btn primary block" style={{ marginTop: 12 }} disabled={!!busy} onClick={apply}>{busy || 'Так, перенести'}</button>
        <button className="btn block" style={{ marginTop: 8 }} disabled={!!busy} onClick={() => { setPlan(null); setFile(null); }}>Скасувати</button>
      </div>}
      {has && <button className="btn danger block" style={{ marginTop: 16 }} disabled={!!busy} onClick={undo}>{busy || 'Прибрати перенесену історію'}</button>}
    </div>
  );
}

/** Backup copies on the user's own Google Drive (10.12): for restoring everything if the app breaks; nothing to read there. */
function TBackup() {
  const { toast } = useTalko();
  const [st, setSt] = useState<any>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(false);
  const load = () => get('/backup').then(setSt).catch((e) => toast(e.message, true));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const go = async (fn: () => Promise<any>, ok: string) => { setBusy(true); try { const r = await fn(); toast(ok + (r?.operations != null ? ` — ${r.operations} операцій` : '')); setEdit(false); } catch (e: any) { toast(e.message, true); } finally { setBusy(false); load(); } };
  if (!st) return <div className="empty">…</div>;
  const when = st.lastAt ? new Date(st.lastAt).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <div>
      <div className="card" style={{ marginBottom: 12 }}>
        {st.connected
          ? <><b style={{ color: st.lastError ? '#ff9f0a' : '#30d158' }}>{st.lastError ? '⚠️ Остання спроба не вдалася' : '✅ Копії зберігаються'}</b>
              <div className="faint" style={{ marginTop: 6 }}>Папка на Диску: «{st.folder}». {when ? `Остання копія: ${when}.` : 'Копій ще немає.'}</div>
              {st.lastError && <div className="error" style={{ marginTop: 6 }}>{st.lastError}</div>}
              <div className="faint" style={{ marginTop: 6 }}>Копія робиться сама після змін (раз на 20 хвилин) і щонайменше раз на день. Зберігаються останні 90.</div>
              <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy} onClick={() => go(() => post('/backup/now'), 'Копію збережено на Диск')}>{busy ? 'Зберігаю…' : '💾 Зробити копію зараз'}</button>
              {!edit && <button className="btn block" style={{ marginTop: 8 }} onClick={() => setEdit(true)}>Змінити підключення</button>}</>
          : <div className="faint">Застосунок зберігатиме копії всіх ваших даних у ваш Google Диск, щоб усе можна було відновити, якщо з застосунком щось трапиться.</div>}
      </div>
      {(!st.connected || edit) && <div className="card">
        <b>1.</b> Скопіюйте скрипт:
        <button className="btn block" style={{ marginTop: 8 }} onClick={async () => { try { await navigator.clipboard.writeText(st.script); toast('Скрипт скопійовано'); } catch { toast('Не вдалося скопіювати — виділіть текст нижче', true); } }}>📋 Скопіювати скрипт</button>
        <textarea className="input" readOnly value={st.script} style={{ marginTop: 8, height: 90, fontSize: 11, fontFamily: 'monospace' }} onFocus={(e) => e.currentTarget.select()} />
        <div style={{ marginTop: 12 }}><b>2.</b> Відкрийте <a href="https://script.google.com/home/projects/create" target="_blank" rel="noreferrer">script.google.com</a> (увійдіть у свій Google), видаліть увесь текст і вставте скрипт. Натисніть 💾 «Зберегти».</div>
        <div style={{ marginTop: 12 }}><b>3.</b> «Розгорнути» → «Нове розгортання» → тип «Веб-застосунок». «Виконувати від імені»: <b>Я</b>. «Хто має доступ»: <b>Усі</b>. Натисніть «Розгорнути» і дозвольте доступ до Диска.</div>
        <div style={{ marginTop: 12 }}><b>4.</b> Скопіюйте «URL веб-застосунку» і вставте сюди:</div>
        <input className="input" style={{ marginTop: 8 }} placeholder="https://script.google.com/macros/s/…/exec" value={url} onChange={(e) => setUrl(e.target.value.trim())} />
        <button className="btn primary block" style={{ marginTop: 10 }} disabled={busy || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)} onClick={() => go(() => post('/backup', { url }), 'Підключено, перша копія вже на Диску')}>{busy ? 'Перевіряю…' : 'Підключити'}</button>
      </div>}
    </div>
  );
}

/** Sounds for a new income, expense and transfer: tap to hear and choose (kept on the phone). */
/** Local calendar day of an ISO time (a queued change keeps the day it was made). */
function localDay(iso: string) { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

/**
 * Volume slider that follows the finger (Юрій 19.12: «бігунки погано реагують на рух»): the phone's own slider fought the page
 * scroll and rebuilt the sounds on every step. Here the whole wide strip is the grip, the page does not scroll under the finger,
 * the number moves at once and the sound is rebuilt only when the finger is lifted.
 */
function VolSlider({ value, onMove, onDone }: { value: number; onMove: (v: number) => void; onDone: (v: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const cur = useRef(value);
  const at = (x: number) => { const r = ref.current!.getBoundingClientRect(); return Math.round(Math.max(0, Math.min(1, (x - r.left) / r.width)) * 20) / 20; };
  const move = (x: number) => { const v = at(x); if (v !== cur.current) { cur.current = v; onMove(v); } };
  const pct = Math.round(value * 100);
  return (
    <div ref={ref} role="slider" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      style={{ position: 'relative', height: 44, marginTop: 4, touchAction: 'none', cursor: 'pointer' }}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); cur.current = value; move(e.clientX); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e.clientX); }}
      onPointerUp={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); onDone(cur.current); }}
      onPointerCancel={() => onDone(cur.current)}>
      <div style={{ position: 'absolute', left: 0, right: 0, top: 19, height: 6, borderRadius: 3, background: '#3a3a3c' }} />
      <div style={{ position: 'absolute', left: 0, width: pct + '%', top: 19, height: 6, borderRadius: 3, background: '#30d158' }} />
      <div style={{ position: 'absolute', left: `calc(${pct}% - 14px)`, top: 8, width: 28, height: 28, borderRadius: 14, background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.5)' }} />
    </div>
  );
}

function TSounds() {
  const [ch, setCh] = useState(SND.choice());
  const [vol, setVol] = useState(SND.volume());
  const [fastOn, setFastOn] = useState(SND.fast());
  const [evVol, setEvVol] = useState(() => Object.fromEntries((Object.keys(SND.OPTIONS) as SND.SoundEvent[]).map((e) => [e, SND.eventVolume(e)])) as Record<SND.SoundEvent, number>);
  const rows: Array<[SND.SoundEvent, string]> = [['income', 'Надходження коштів'], ['expense', 'Витрата'], ['transfer', 'Переказ з рахунку на рахунок'], ['delete', 'Видалення операції'], ['keys', 'Клацання клавіш калькулятора'], ['backspace', 'Клавіша стирання ⌫'], ['comma', 'Клавіша коми']];
  return (
    <div>
      <div className="faint" style={{ margin: '0 4px 10px' }}>Натисніть варіант — він прозвучить і стане вибраним. Якщо на iPhone увімкнено беззвучний режим, звуку не буде.</div>
      <div className="card" style={{ marginBottom: 12 }}>
        <button className="item" style={{ width: '100%' }} onClick={() => { const on = !fastOn; SND.setFast(on); setFastOn(on); setTimeout(() => SND.play('income'), 150); }}>
          <span className="ic">⚡</span><div className="main"><div className="t1">Миттєвий звук</div><div className="t2 faint">Звук без найменшої затримки. Якщо після вмикання звуків не чути — вимкніть.</div></div>
          <span style={{ color: fastOn ? '#30d158' : '#8e8e93', fontSize: 20 }}>{fastOn ? '✓' : '○'}</span>
        </button>
      </div>
      <div className="card" style={{ marginBottom: 12 }}>
        <b>Загальна гучність: {Math.round(vol * 100)}%</b>
        <VolSlider value={vol} onMove={setVol} onDone={(v) => { SND.setVolume(v); setVol(v); SND.play('income'); }} />
      </div>
      {rows.map(([ev, title]) => (
        <div key={ev} className="card" style={{ marginBottom: 12 }}>
          <b>{title}</b>
          {ch[ev] !== 'off' && <div style={{ marginTop: 8 }}>
            <div className="faint">Гучність: {Math.round(evVol[ev] * 100)}%</div>
            <VolSlider value={evVol[ev]} onMove={(v) => setEvVol((x) => ({ ...x, [ev]: v }))} onDone={(v) => { SND.setEventVolume(ev, v); setEvVol((x) => ({ ...x, [ev]: v })); SND.play(ev); }} />
          </div>}
          <div className="list" style={{ marginTop: 8 }}>
            {[...SND.OPTIONS[ev], { id: 'off', name: 'Без звуку' }].map((o) => (
              <button key={o.id} className="item" onPointerDown={() => { if (o.id !== 'off') SND.playId(o.id, SND.effVolume(ev)); }} onClick={() => { SND.setChoice(ev, o.id); setCh(SND.choice()); }}>
                <span className="ic">{o.id === 'off' ? '🔇' : '▶️'}</span><div className="main"><div className="t1">{o.name}</div></div>{ch[ev] === o.id ? <span style={{ color: '#30d158', fontSize: 20 }}>✓</span> : null}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The app's own books instead of TALKO (Юрій, 13.12): a check copy with every balance compared, then the switch. */
function TOwn() {
  const { toast, changedAll } = useTalko();
  const [st, setSt] = useState<any>(null);
  const [busy, setBusy] = useState<'' | 'check' | 'switch'>('');
  const load = () => get('/own/status').then(setSt).catch((e) => toast(e.message, true));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const run = async (kind: 'check' | 'switch') => {
    setBusy(kind);
    try {
      const r = kind === 'check' ? await post('/own/import') : await post('/own/switch');
      if (kind === 'switch') { if (r.switched) { toast('Готово: застосунок працює на власній базі'); changedAll(); } else toast('Залишки не збіглися — не перемкнено', true); }
      else toast(r.allOk ? 'Усі залишки збігаються' : 'Є розбіжності — див. нижче', !r.allOk);
    } catch (e: any) { toast(e.message, true); } finally { setBusy(''); load(); }
  };
  if (!st) return <div className="empty">…</div>;
  const rep = st.report;
  const fmt = (v: string, c: string) => money(v, c);
  return (
    <div>
      <div className="card" style={{ marginBottom: 12 }}>
        {st.enabled
          ? <><b style={{ color: '#30d158' }}>✅ Застосунок працює на власній базі</b>
              <div className="faint" style={{ marginTop: 6 }}>Усі записи зберігаються в застосунку, копії — на Google Диску. TALKO більше не використовується.</div></>
          : <><div className="faint">Застосунок перенесе з TALKO всю історію, залишки, статті й файли у власну базу і звірить кожен рахунок до копійки. Перемкнеться лише тоді, коли все збігається. TALKO при цьому нічого не змінюється.</div>
              <button className="btn block" style={{ marginTop: 12 }} disabled={!!busy} onClick={() => run('check')}>{busy === 'check' ? 'Переношу й звіряю… (до хвилини)' : '🔍 Перевірити перенесення'}</button>
              {rep?.allOk && <button className="btn primary block" style={{ marginTop: 8 }} disabled={!!busy} onClick={() => run('switch')}>{busy === 'switch' ? 'Перемикаю…' : '🏠 Перейти на власну базу'}</button>}</>}
      </div>
      {rep && <div className="card">
        <div className="faint">Перевірка {new Date(rep.at).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}: {rep.operations} операцій, {rep.transfers} переказів, {rep.categories} статей, файлів {rep.files}.</div>
        <table style={{ width: '100%', marginTop: 8, fontSize: 14, borderCollapse: 'collapse' }}>
          <thead><tr className="faint"><td>Рахунок</td><td style={{ textAlign: 'right' }}>TALKO</td><td style={{ textAlign: 'right' }}>Застосунок</td><td /></tr></thead>
          <tbody>{rep.rows.map((r: any) => <tr key={r.id}><td>{r.name}</td><td className="num" style={{ textAlign: 'right' }}>{fmt(r.talko, r.currency)}</td><td className="num" style={{ textAlign: 'right' }}>{fmt(r.app, r.currency)}</td><td style={{ textAlign: 'right' }}>{r.ok ? '✅' : '❌'}</td></tr>)}</tbody>
        </table>
        {rep.warnings?.map((w: string, i: number) => <div key={i} className="error" style={{ marginTop: 6 }}>{w}</div>)}
      </div>}
    </div>
  );
}

/** TALKO accounts «Банк ФОП / ПВ-… / Баня» fed from the app (14.12): the list first, «Так», then they follow in the background. */
function TMirror() {
  const { toast } = useTalko();
  const [st, setSt] = useState<any>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => get('/talko-mirror').then(setSt).catch((e) => toast(e.message, true));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!st) return <div className="empty">…</div>;
  const p = st.plan;
  const n = (v: string) => money(v, 'UAH');
  const go = async (path: string, msg: string) => { setBusy(true); try { await post(path); toast(msg); window.setTimeout(load, 4000); } catch (e: any) { toast(e.message, true); } finally { setBusy(false); } };
  return (
    <div>
      <div className="card" style={{ marginBottom: 12 }}>
        {st.enabled
          ? <><b style={{ color: '#30d158' }}>✅ Працює</b>
              <div className="faint" style={{ marginTop: 6 }}>Нові, змінені й видалені записи цих статей самі потрапляють у TALKO на свій рахунок і проєкт (кожні 5 хв).</div>
              {st.last_run && <div className="faint" style={{ marginTop: 6 }}>Остання синхронізація: {new Date(st.last_run).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}{st.report ? ` · записано ${st.report.created}, змінено ${st.report.edited}, прибрано ${st.report.deleted}` : ''}</div>}
              {st.last_error && <div className="error" style={{ marginTop: 6 }}>{st.last_error}</div>}
              <button className="btn block" style={{ marginTop: 10 }} disabled={busy} onClick={() => go('/talko-mirror/sync', 'Синхронізую…')}>🔄 Синхронізувати зараз</button></>
          : <><div className="faint">Ось що буде записано в TALKO з «Гроші ОК». Витрата, сплачена з особистих рахунків, додає на рахунок бізнесу ще й надходження «Внесок власника». Застосунок при цьому нічого не змінює.</div>
              <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy} onClick={() => go('/talko-mirror/enable', 'Переношу в TALKO…')}>✅ Так, перенести в TALKO</button></>}
      </div>
      {p?.targets.map((t: any) => (
        <div key={t.key} className="card" style={{ marginBottom: 8 }}>
          <button className="item" style={{ width: '100%', background: 'none', padding: 0 }} onClick={() => setOpen(open === t.key ? null : t.key)}>
            <div className="main" style={{ textAlign: 'left' }}><div className="t1">{t.name}</div><div className="faint">{t.count} записів · надходження {n(t.income)} · витрати {n(t.expense)}</div></div>
          </button>
          {open === t.key && <div style={{ marginTop: 8, fontSize: 14 }}>
            {t.rows.length === 0 && <div className="faint">Поки нічого</div>}
            {t.rows.map((r: any) => <div key={r.key} style={{ display: 'flex', gap: 8, padding: '4px 0', borderTop: '1px solid rgba(255,255,255,.08)' }}>
              <span className="faint" style={{ minWidth: 46 }}>{r.date.slice(8, 10)}.{r.date.slice(5, 7)}</span>
              <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{r.description}</span>
              <span className="num" style={{ color: r.type === 'income' ? '#30d158' : undefined, whiteSpace: 'nowrap' }}>{r.type === 'income' ? '+' : '−'}{n(r.amount)}{r.done ? ' ✓' : ''}</span>
            </div>)}
          </div>}
        </div>
      ))}
      {p?.skipped?.length > 0 && <div className="card"><div className="error">Без суми в гривнях, не переноситься: {p.skipped.map((x: any) => `${x.date} ${x.amount} ${x.currency}`).join(', ')}</div></div>}
    </div>
  );
}

/** Кредобанк SMS → server via an iPhone «Команди» automation (20.12): the address to paste there. */
function TKredo() {
  const [st, setSt] = useState<any>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => { get('/sms-hook').then(setSt).catch(() => {}); }, []);
  if (!st) return <div className="card"><div className="faint">Завантаження…</div></div>;
  const copy = async () => { try { await navigator.clipboard.writeText(st.url); setCopied(true); window.setTimeout(() => setCopied(false), 3000); } catch { /* selectable below */ } };
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      {st.lastEvent
        ? <b style={{ color: '#30d158' }}>✅ SMS Кредобанку приходять (остання: {new Date(st.lastEvent).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })})</b>
        : <div className="faint">Адреса для автоматизації «Команди»:</div>}
      {st.lastHit && <div className="faint" style={{ marginTop: 6 }}>Останній виклик: {new Date(st.lastHit).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} · {st.lastHitKind}</div>}
      <div style={{ marginTop: 8, fontSize: 13, overflowWrap: 'anywhere', userSelect: 'all', WebkitUserSelect: 'all' as any }}>{st.url}</div>
      <button className="btn primary block" style={{ marginTop: 10 }} onClick={copy}>{copied ? '✅ Скопійовано' : '📋 Скопіювати адресу'}</button>
      <div style={{ height: 140 }} />
    </div>
  );
}

/** monobank personal API token → webhook: card payments come in by themselves (20.12). */
function TMono() {
  const [st, setSt] = useState<any>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const load = () => get('/mono').then(setSt).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const go = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  const connect = () => go(async () => { const r: any = await post('/mono', { token }); setToken(''); setDone(`Підключено: ${r.cards} карт., рахунок «${r.account}». Покупки за останні 2 дні підтягнуться протягом кількох хвилин.`); await load(); });
  if (!st) return <div className="card"><div className="faint">{error ?? 'Завантаження…'}</div></div>;
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      {st.connected
        ? <>
            <b style={{ color: '#30d158' }}>✅ monobank підключено</b>
            <div className="faint" style={{ marginTop: 6 }}>Кожна покупка з картки Моно сама записується на рахунок «Моно», а бот пише, що записано.</div>
            {st.lastEvent && <div className="faint" style={{ marginTop: 6 }}>Остання операція: {new Date(st.lastEvent).toLocaleString('uk-UA', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}</div>}
            {done && <div style={{ marginTop: 6 }}>{done}</div>}
            {st.lastError && <div className="error" style={{ marginTop: 6 }}>{st.lastError}</div>}
            <button className="btn block" style={{ marginTop: 10 }} disabled={busy} onClick={() => go(async () => { await del('/mono'); setDone(null); await load(); })}>Відключити monobank</button>
          </>
        : <>
            <ol className="faint" style={{ margin: '0 0 10px 18px', padding: 0, lineHeight: 1.5 }}>
              <li>На комп'ютері відкрийте <a href="https://api.monobank.ua/" target="_blank" rel="noreferrer">api.monobank.ua</a> і відскануйте QR-код застосунком monobank.</li>
              <li>Скопіюйте токен (довгий рядок) і вставте сюди.</li>
            </ol>
            <input className="input" placeholder="Токен monobank" autoCapitalize="off" autoCorrect="off" value={token} enterKeyHint="go" onChange={(e) => setToken(e.target.value.trim())}
              onKeyDown={(e) => { if (e.key === 'Enter' && !busy && token.length >= 20) connect(); }} />
            <button className="btn primary block" style={{ marginTop: 10 }} disabled={busy || token.length < 20} onClick={connect}>{busy ? 'Підключаю…' : 'Підключити monobank'}</button>
          </>}
      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
    </div>
  );
}

/** PrivatBank notifications forwarded to the user's own bot — no sign-in to the Telegram account. */
function TBankBot() {
  const [st, setSt] = useState<any>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => get('/bank-bot').then(setSt).catch((e) => setError(e.message));
  useEffect(() => { load(); const t = window.setInterval(load, 5000); return () => window.clearInterval(t); }, []);
  const go = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  if (!st) return <div className="card"><div className="faint">{error ?? 'Завантаження…'}</div></div>;
  if (st.connected) return (
    <div className="card" style={{ marginBottom: 12 }}>
      <b>Бот @{st.username}</b>
      {st.linked
        ? <div style={{ marginTop: 6 }}>✅ Працює. Пересилайте йому сповіщення ПриватБанку (утримати повідомлення → «Переслати» → бот). Відомі отримувачі записуються самі, для нових бот покаже кнопки статей.</div>
        : <>
            <div className="faint" style={{ marginTop: 6 }}>Останній крок: відкрийте бота і натисніть «Start» — так він знатиме, що це ви.</div>
            <a className="btn primary block" style={{ marginTop: 10, textAlign: 'center' }} href={`https://t.me/${st.username}?start=${st.linkCode}`} target="_blank" rel="noreferrer">Відкрити бота в Telegram</a>
          </>}
      {st.lastError && <div className="error" style={{ marginTop: 6 }}>{st.lastError}</div>}
      <button className="btn block" style={{ marginTop: 10 }} disabled={busy} onClick={() => go(async () => { await del('/bank-bot'); await load(); })}>Відключити бота</button>
    </div>
  );
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <b>Через свого бота (рекомендовано)</b>
      <ol className="faint" style={{ margin: '8px 0 10px 18px', padding: 0, lineHeight: 1.5 }}>
        <li>У Telegram відкрийте <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a> → «Start» → надішліть <b>/newbot</b>.</li>
        <li>Назва: <b>Гроші ОК</b>; ім'я бота: будь-яке латиницею, що закінчується на <b>bot</b> (напр. <b>groshiok_yurii_bot</b>).</li>
        <li>BotFather надішле токен (довгий рядок з двокрапкою) — скопіюйте його сюди.</li>
      </ol>
      <input className="input" placeholder="Токен бота від @BotFather" autoCapitalize="off" autoCorrect="off" value={token} enterKeyHint="go" onChange={(e) => setToken(e.target.value.trim())}
        onKeyDown={(e) => { if (e.key === 'Enter' && !busy && token.length >= 30) go(async () => { await post('/bank-bot', { token }); setToken(''); await load(); }); }} />
      <button className="btn primary block" style={{ marginTop: 10 }} disabled={busy || token.length < 30} onClick={() => go(async () => { await post('/bank-bot', { token }); setToken(''); await load(); })}>Підключити бота</button>
      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
      <div style={{ height: 140 }} />
    </div>
  );
}

/** Sign in to the user's own Telegram once, so payments from the PrivatBank chat are written by themselves. */
function TBankTg() {
  const [st, setSt] = useState<any>(null);
  const [f, setF] = useState({ apiId: '', apiHash: '', phone: '+380', code: '', password: '' });
  const [step, setStep] = useState<'form' | 'code' | 'password'>('form');
  const [sent, setSent] = useState<{ sentTo: string; next: string | null } | null>(null);
  const [qr, setQr] = useState<any>(null);
  useEffect(() => {
    if (!qr || qr.state === 'done' || qr.state === 'error' || qr.state === 'none') return;
    const t = window.setTimeout(() => get('/bank-tg/qr').then((r) => { setQr(r); if (r.state === 'done') load(); }).catch(() => {}), 2000);
    return () => window.clearTimeout(t);
  }, [qr]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => get('/bank-tg').then((r) => { setSt(r); if (r.status === 'code') setStep('code'); if (r.status === 'password') setStep('password'); }).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const go = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  if (!st) return <div className="empty">{error ?? 'Завантаження…'}</div>;
  if (st.status === 'ok') return (
    <div className="card">
      <div>✅ Підключено: {st.phone}</div>
      <div className="faint" style={{ marginTop: 6 }}>{st.bankChat ? `Слухаю лише чат «${st.bankChat}». Відомі отримувачі записуються самі, нові — чекають у «Витратах» («На яку статтю?»).` : (st.lastError ?? 'Чат ПриватБанку ще не знайдено')}</div>
      {st.lastError && st.bankChat && <div className="error" style={{ marginTop: 6 }}>{st.lastError}</div>}
      <button className="btn danger block" style={{ marginTop: 14 }} disabled={busy} onClick={() => go(async () => { await del('/bank-tg'); setStep('form'); await load(); })}>Відключити Telegram</button>
    </div>
  );
  return (
    <div className="card">
      {step === 'form' && qr && qr.state !== 'none' && (<>
        {qr.state === 'wait' && qr.image && <>
          <div style={{ background: '#fff', padding: 10, borderRadius: 12, width: 'fit-content', margin: '0 auto' }}><img src={qr.image} alt="QR" style={{ width: 240, height: 240, display: 'block' }} /></div>
          <ol className="faint" style={{ margin: '10px 0 0 18px', padding: 0, lineHeight: 1.5 }}>
            <li>На <b>телефоні</b> відкрийте Telegram → <b>Налаштування</b> → <b>Пристрої</b>.</li>
            <li>Натисніть <b>«Підключити пристрій»</b> (Link Desktop Device).</li>
            <li>Наведіть камеру на цей QR-код. Код оновлюється сам кожні ~30 с.</li>
          </ol>
        </>}
        {qr.state === 'wait' && !qr.image && <div className="faint">Готую QR-код…</div>}
        {qr.state === 'password' && <>
          <div className="faint" style={{ marginBottom: 8 }}>У вас увімкнений хмарний пароль Telegram{qr.hint ? ` (підказка: ${qr.hint})` : ''}. Введіть його.</div>
          {qr.error && <div className="error" style={{ marginBottom: 8 }}>Невірний пароль, спробуйте ще раз.</div>}
          <input className="input" type="password" placeholder="Пароль Telegram" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          <button className="btn primary block" style={{ marginTop: 10 }} disabled={busy || !f.password} onClick={() => go(async () => { const r = await post('/bank-tg/qr/password', { password: f.password }); setF({ ...f, password: '' }); setQr(r); if (r.state === 'done') await load(); })}>Увійти</button>
        </>}
        {qr.state === 'error' && <div className="error">Telegram: {qr.error}</div>}
        <button className="btn block" style={{ marginTop: 10 }} onClick={() => setQr(null)}>Назад</button>
      </>)}
      {step === 'form' && !(qr && qr.state !== 'none') && (<>
        <div className="faint" style={{ marginBottom: 10 }}>
          Один раз: відкрийте <b>my.telegram.org</b> → увійдіть своїм номером → «API development tools» → створіть застосунок (будь-яка назва) → скопіюйте <b>api_id</b> і <b>api_hash</b> сюди.
          Сервер читатиме лише чат ПриватБанку.
        </div>
        <input className="input" inputMode="numeric" placeholder="api_id (цифри)" value={f.apiId} onChange={(e) => setF({ ...f, apiId: e.target.value })} />
        <input className="input" style={{ marginTop: 8 }} placeholder="api_hash" autoCapitalize="off" autoCorrect="off" value={f.apiHash} onChange={(e) => setF({ ...f, apiHash: e.target.value.trim() })} />
        <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy || !f.apiId || !f.apiHash}
          onClick={() => go(async () => setQr(await post('/bank-tg/qr', { apiId: f.apiId, apiHash: f.apiHash })))}>Увійти через QR-код (рекомендовано)</button>
        <div className="faint" style={{ margin: '14px 0 6px' }}>Або за кодом у Telegram (код іноді не приходить):</div>
        <input className="input" inputMode="tel" placeholder="Номер телефону Telegram" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        <button className="btn block" style={{ marginTop: 8 }} disabled={busy || !f.apiId || !f.apiHash || f.phone.length < 10}
          onClick={() => go(async () => { const r = await post('/bank-tg/start', { apiId: f.apiId, apiHash: f.apiHash, phone: f.phone }); setSent(r); setF((x) => ({ ...x, code: '' })); setStep('code'); })}>Отримати код</button>
      </>)}
      {step === 'code' && (<>
        <div className="faint" style={{ marginBottom: 10 }}>{sent ? <>Telegram надіслав код <b>{sent.sentTo}</b>. Введіть саме новий код (не той, що був для сайту my.telegram.org).</> : 'Введіть код від Telegram.'}</div>
        <input className="input" inputMode="numeric" autoComplete="one-time-code" placeholder="Код" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
        <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy || f.code.length < 4}
          onClick={() => go(async () => { const r = await post('/bank-tg/code', { code: f.code }); if (r.needPassword) setStep('password'); else await load(); })}>Увійти</button>
        {sent?.next && <button className="btn block" style={{ marginTop: 8 }} disabled={busy} onClick={() => go(async () => { const r = await post('/bank-tg/resend'); setSent(r); })}>Код не прийшов — надіслати {sent.next.startsWith('SMS') ? 'SMS' : 'інакше'}</button>}
        <button className="btn block" style={{ marginTop: 8 }} onClick={() => setStep('form')}>Назад</button>
      </>)}
      {step === 'password' && (<>
        <div className="faint" style={{ marginBottom: 10 }}>У вас увімкнена двоетапна перевірка. Введіть свій хмарний пароль Telegram.</div>
        <input className="input" type="password" placeholder="Пароль Telegram" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy || !f.password}
          onClick={() => go(async () => { await post('/bank-tg/code', { password: f.password }); setF({ ...f, password: '' }); await load(); })}>Увійти</button>
      </>)}
      {busy && <div className="faint" style={{ marginTop: 8 }}>Зачекайте…</div>}
      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
    </div>
  );
}

/** Transfers still on the phone (not in TALKO yet) — the server marks the bank notices they explain. */
const phoneTransfers = () => SY.ops().flatMap((o) => o.kind === 'transfer' ? [{ fromAccountId: o.body.fromAccountId, toAccountId: o.body.toAccountId, amount: o.body.amount, ...(o.body.amountTo ? { amountTo: o.body.amountTo } : {}), date: o.body.date ?? o.at.slice(0, 10) }] : []);
function coverTransfers(): Promise<unknown> {
  const t = phoneTransfers();
  return t.length ? post('/bank-inbox/cover', { transfers: t }).catch(() => {}) : Promise.resolve();
}
/** Offline too: a bank notice that is one side of a transfer on the phone is not shown. */
function coveredByPhone(x: any) {
  const n = (v: unknown) => Number(String(v ?? '').replace(/\s/g, '').replace(',', '.'));
  const day = Date.parse(x.occurredAt);
  return phoneTransfers().some((t) => Math.abs(Date.parse(t.date + 'T12:00:00Z') - day) < 1.5 * 86400_000 && (x.type === 'income'
    ? (!x.accountId || x.accountId === t.toAccountId) && n(t.amountTo ?? t.amount) === n(x.amount)
    : (!x.accountId || x.accountId === t.fromAccountId) && n(t.amount) === n(x.amount)));
}

/** Payments from PrivatBank that wait for a category («На яку статтю?»); the choice is remembered for the payee. */
function TBankInbox({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { categories, accounts, toast, changed } = useTalko();
  const [items, setItems] = useState<any[] | null>(null);
  const [cur, setCur] = useState<any>(null);
  const load = () => coverTransfers().finally(() => get('/bank-inbox').then((r) => setItems(r.filter((x: any) => x.status === 'pending' && !coveredByPhone(x)))).catch(() => setItems([])));
  useEffect(() => { load(); }, []);
  async function choose(categoryId: string) {
    const it = cur; setCur(null);
    setItems((x) => (x ?? []).filter((y) => y.id !== it.id));
    try {
      const r = await post('/bank-inbox/' + it.id, { categoryId, type: it.type ?? (categories.find((c) => c.id === categoryId)?.type), accountId: it.accountId ?? undefined });
      toast(r.status === 'dup' ? 'Вже записано — дубль не заношу' : 'Записано'); await changed(); onDone();
    } catch (e: any) { toast('Не записано: ' + e.message, true); load(); }
  }
  const type = cur?.type ?? 'expense';
  return (
    <div className="m-hist">
      <div className="m-picker-top"><button onClick={cur ? () => setCur(null) : onClose} aria-label="Назад">‹</button><b>{cur ? 'На яку статтю?' : 'Нові платежі з банків'}</b><span /></div>
      {!cur && (
        <div className="list">
          {items === null && <div className="empty">Завантаження…</div>}
          {items?.length === 0 && <div className="empty">Нових платежів немає</div>}
          {items?.map((it) => (
            <div key={it.id} className="item" style={{ alignItems: 'center' }}>
              <div className="main" onClick={() => setCur(it)}>
                <div className="t1">{it.merchant || it.raw.slice(0, 60)}</div>
                <div className="t2">{accounts.find((a) => a.id === it.accountId)?.name ?? 'Приват'} · {new Date(it.occurredAt).toLocaleString('uk-UA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}{it.type === 'income' ? ' · дохід' : ''}</div>
              </div>
              <b className="num" style={{ color: it.type === 'income' ? 'var(--income)' : 'var(--expense)' }}>{it.amount ? wholeUnits(Number(String(it.amount).replace(',', '.'))) + ' ₴' : '?'}</b>
              {/* 30.12 Юрій «Що це, платіж не пройшов?»: the way to record it must be a visible button, not only a tap on the name */}
              <button className="btn small primary" style={{ marginLeft: 8 }} onClick={() => setCur(it)}>Записати</button>
              <button className="btn small" style={{ marginLeft: 6 }} onClick={async () => { setItems((x) => (x ?? []).filter((y) => y.id !== it.id)); await post('/bank-inbox/' + it.id + '/ignore').catch(() => {}); onDone(); }}>Пропустити</button>
            </div>
          ))}
        </div>
      )}
      {cur && (
        <div style={{ padding: 12, overflowY: 'auto' }}>
          <div className="faint" style={{ marginBottom: 8 }}>{cur.raw}</div>
          <div className="row" style={{ marginBottom: 10 }}>
            <button className={'btn small' + (type === 'expense' ? ' primary' : '')} onClick={() => setCur({ ...cur, type: 'expense' })}>Витрата</button>
            <button className={'btn small' + (type === 'income' ? ' primary' : '')} onClick={() => setCur({ ...cur, type: 'income' })}>Дохід</button>
          </div>
          <div className="m-cats">
            {categories.filter((c) => c.type === type && !/^(exp|inc)_/.test(c.id) && shownCat(c) && (!categories.some((x) => x.parentId === c.id && shownCat(x)) || /пв-?\s*\d/i.test(c.name))).map((c) => (
              <button key={c.id} className="m-cat" onClick={() => choose(c.id)}><span className="ic"><CatEmoji name={c.name} /></span><span className="lbl">{c.name}</span></button>
            ))}
          </div>
          <div className="faint" style={{ marginTop: 10 }}>Вибір запам'ятаю: наступні платежі цьому отримувачу запишуться самі.</div>
        </div>
      )}
    </div>
  );
}

/** Connect / disconnect TALKO (also shown in local mode under Menu → Bank connections). */
export function TalkoConnect() {
  const { t } = useT();
  const [status, setStatus] = useState<any>(null);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { get('/talko/status').then(setStatus).catch((e) => setError(e.message)); }, []);
  async function connect() {
    setBusy(true); setError(null);
    try { await post('/talko/connect', { url, apiKey: key }); location.reload(); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  }
  async function disconnect() {
    if (!confirm('Відключити TALKO? Застосунок повернеться до власної бази.')) return;
    await del('/talko'); location.reload();
  }
  if (!status) return <div className="empty">{error ?? '…'}</div>;
  return (
    <div className="card">
      <p className="faint" style={{ marginTop: 0 }}>Після підключення застосунок показує рахунки, статті, проєкти й операції з TALKO, а нові витрати, доходи й перекази записує в TALKO (з підтвердженням). Власна база застосунку при цьому не використовується.</p>
      {status.configured ? (
        <>
          <div className="row between"><b>{status.companyName}</b><span className={status.status === 'ok' ? 'c-income' : 'c-danger'}>● {status.status}</span></div>
          <div className="faint">{status.host} · {status.role}</div>
          {status.lastError && status.status !== 'ok' && <div className="error" style={{ marginTop: 8 }}>{status.lastError}</div>}
          <button className="btn danger block" style={{ marginTop: 12 }} onClick={disconnect}>{t.disconnect}</button>
        </>
      ) : (
        <>
          <Field label="Адреса MCP-сервера TALKO (https://…)"><input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/mcp" autoComplete="off" /></Field>
          <Field label="API-ключ TALKO"><input className="input" type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" /></Field>
          <p className="faint">Ключ зберігається на сервері зашифрованим і в застосунку більше не показується.</p>
          <ErrorBox error={error} />
          <button className="btn primary block" disabled={busy || !url || key.length < 10} onClick={connect}>{t.connect}</button>
        </>
      )}
    </div>
  );
}

/** 25.12 Юрій «Постав подвійний захист»: what protects the account, and the password change. */
function TSecurity() {
  const [pw, setPw] = useState({ current: '', next: '', again: '' });
  const [msg, setMsg] = useState<{ m: string; err?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  async function change() {
    if (pw.next !== pw.again) { setMsg({ m: 'Новий пароль і повтор не збігаються', err: true }); return; }
    setBusy(true);
    try { await post('/auth/password', { current: pw.current, next: pw.next }); setPw({ current: '', next: '', again: '' }); setMsg({ m: 'Пароль змінено. Усі інші пристрої вийшли з акаунта.' }); }
    catch (e: any) { setMsg({ m: e.message, err: true }); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="card" style={{ marginBottom: 12, lineHeight: 1.45 }}>
        <div>🔐 Вхід на новому пристрої — у два кроки: пароль і код, який приходить у ваш Telegram-бот «Гроші ОК».</div>
        <div style={{ marginTop: 8 }}>🔔 Про кожен новий вхід і про невірні паролі бот одразу пише вам.</div>
        <div style={{ marginTop: 8 }}>⛔ Після 10 невірних паролів вхід блокується на годину.</div>
        <div style={{ marginTop: 8 }}>📱 Цей телефон, де ви вже увійшли, працює як і раніше, і без інтернету теж.</div>
      </div>
      <div className="card">
        <div className="faint" style={{ marginBottom: 8 }}>Змінити пароль (усі інші пристрої вийдуть)</div>
        <input className="input" type="password" autoComplete="current-password" placeholder="Поточний пароль" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        <input className="input" style={{ marginTop: 8 }} type="password" autoComplete="new-password" placeholder="Новий пароль (від 8 знаків)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
        <input className="input" style={{ marginTop: 8 }} type="password" autoComplete="new-password" placeholder="Повторіть новий пароль" value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} />
        {msg && <div className={msg.err ? 'error' : 'faint'} style={{ marginTop: 8 }}>{msg.m}</div>}
        <button className="btn primary block" style={{ marginTop: 12 }} disabled={busy || !pw.current || pw.next.length < 8} onClick={change}>Змінити пароль</button>
      </div>
    </>
  );
}
