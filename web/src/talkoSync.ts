/**
 * Offline-first outbox for TALKO writes. Every change is applied in the app at once and stored in
 * localStorage; the queue is sent to TALKO in the background, in order, with retries. It survives
 * closing the app, so nothing typed is lost when the network or TALKO is slow.
 */
import { ApiError, api } from './api';
import { play } from './sounds';

export interface TxItem {
  id: string; type: 'income' | 'expense'; amount: string; currency: string; accountId: string; categoryName: string | null;
  comment: string; counterparty: string; occurredAt: string; localDate: string; time?: string | null;
}
export type Op = OpBase & (
  | { id: string; kind: 'add'; tmpId: string; at: string; tries: number; body: { type: 'income' | 'expense'; amount: string; accountId: string; categoryId: string; projectId: string | null; description: string; date: string }; item: TxItem }
  | { id: string; kind: 'delete'; txId: string; at: string; tries: number; item: TxItem }
  | { id: string; kind: 'edit'; txId: string; at: string; tries: number; body: EditBody; prev?: { amount: string; type: 'income' | 'expense'; accountId: string }; categoryName?: string }
  | { id: string; kind: 'transfer'; at: string; tries: number; body: { fromAccountId: string; toAccountId: string; amount: string; amountTo?: string; description?: string; date?: string }; fromCurrency: string; toCurrency: string }
  | { id: string; kind: 'category'; tmpCatId: string; at: string; tries: number; body: { name: string; type: 'income' | 'expense'; parentId: string | null } }
  | { id: string; kind: 'catdel'; catId: string; name: string; moveTo?: string; at: string; tries: number }
  | { id: string; kind: 'catmove'; catId: string; at: string; tries: number; parentId?: string | null; name?: string; archived?: boolean }
  | { id: string; kind: 'filedel'; txId: string; fileId: number; at: string; tries: number });
/** A change TALKO did not take stays on the phone (Юрій, 09.12: the phone first, TALKO only the archive): it keeps counting
 *  in the app, is marked, and is offered to TALKO again later; it never blocks the changes after it. */
interface OpBase { stuck?: string; stuckAt?: number; readd?: boolean }
export interface EditBody { description?: string; date?: string; categoryId?: string; amount?: string; time?: string; day?: string }
export type SyncEvent =
  | { type: 'done'; op: Op; realId?: string }
  | { type: 'failed'; op: Op; message: string }
  | { type: 'change' };

const KEY = 'gok.outbox';
let queue: Op[] = load();
let running = false;
let inflight: string | null = null;
let timer: number | undefined;
let lastError: string | null = null;
const listeners = new Set<(e: SyncEvent) => void>();
// entries that were written to TALKO: temporary id on the phone → TALKO id (so later edits reach the right entry)
const realIds: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem('gok.realIds') ?? '{}'); } catch { return {}; } })();
export const realIdOf = (id: string) => realIds[id] ?? id;
/** Phone journal (Юрій, 11.12: «якщо я ввів — воно нікуди не має дітись»): every entry typed in the app is kept here,
 *  even after TALKO said «saved», until TALKO's own list really shows it. If it does not, it goes back to the queue. */
interface JEntry { op: Extract<Op, { kind: 'add' }>; realId?: string; doneAt?: number; checks?: number }
const JKEY = 'gok.journal';
let journal: Record<string, JEntry> = (() => { try { return JSON.parse(localStorage.getItem(JKEY) ?? '{}'); } catch { return {}; } })();
function saveJournal() {
  const cut = Date.now() - 30 * 86400_000;
  journal = Object.fromEntries(Object.entries(journal).filter(([, j]) => Date.parse(j.op.at) > cut || !j.realId));
  try { localStorage.setItem(JKEY, JSON.stringify(journal)); } catch { /* ignore */ }
}
/** Entries TALKO said it saved but its list has not shown yet: the app keeps showing them. */
export function unconfirmed(): TxItem[] { return Object.values(journal).filter((j) => j.realId).map((j) => ({ ...j.op.item, id: j.realId! })); }
let verifyTimer: number | undefined; let verifying = false;
async function verify() {
  if (verifying) return;
  verifying = true;
  try { await verifyRound(); } finally { verifying = false; }
  window.clearTimeout(verifyTimer);
  if (Object.values(journal).some((j) => j.realId)) verifyTimer = window.setTimeout(verify, 60_000);
}
async function verifyRound() {
  const due = Object.entries(journal).filter(([, j]) => j.realId && Date.now() - (j.doneAt ?? 0) > 4000);
  for (const [tmpId, j] of due) {
    const d = j.op.body.date || j.op.item.localDate;
    let items: any[];
    try {
      const r = await api('GET', '/talko/transactions?' + new URLSearchParams({ from: d, to: d, type: j.op.body.type, accountId: j.op.body.accountId }).toString());
      items = r.items ?? [];
    } catch { continue; /* offline: next time */ }
    if (journal[tmpId]?.realId !== j.realId) continue;
    if (items.some((x) => String(x.id) === j.realId)) { delete journal[tmpId]; saveJournal(); continue; }
    // TALKO does not have it: the entry goes back into the queue (a new send; the server first looks for an earlier write)
    delete journal[tmpId]; delete realIds[tmpId];
    try { localStorage.setItem('gok.realIds', JSON.stringify(realIds)); } catch { /* ignore */ }
    const op = { ...j.op, id: uid(), tries: 0, stuck: undefined, stuckAt: undefined };
    journal[tmpId] = { op }; saveJournal();
    // edits of it are already folded into the entry; they must not go to an id TALKO does not have
    queue = [{ ...op, readd: true }, ...queue.filter((o) => !(o.kind === 'edit' && o.txId === j.realId))]; save(); emit({ type: 'change' }); kick();
  }
}
function journalEdit(id: string, f: (op: Extract<Op, { kind: 'add' }>) => void, drop = false) {
  for (const [k, j] of Object.entries(journal)) if (k === id || j.realId === id) { if (drop) delete journal[k]; else f(j.op); }
  saveJournal();
}

function load(): Op[] { try { return JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { return []; } }
function save() { try { localStorage.setItem(KEY, JSON.stringify(queue)); } catch { /* storage full: keep in memory */ } mirror(); }
// what is only on the phone also goes into the Google Drive backup (sent a little later, quietly; offline it waits)
let mirrorTimer: number | undefined; let mirrored = '';
function mirror() {
  window.clearTimeout(mirrorTimer);
  mirrorTimer = window.setTimeout(() => {
    const js = JSON.stringify(queue);
    if (js === mirrored) return;
    api('POST', '/backup/phone', { ops: queue }).then(() => { mirrored = js; }).catch(() => { /* next change or start tries again */ });
  }, 4000);
}
function emit(e: SyncEvent) { for (const l of listeners) l(e); }

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export function ops() { return queue; }
export function syncError() {
  const n = queue.filter((o) => o.stuck).length;
  return lastError ?? (n ? `Ще не збережено на сервері: ${n} — записи є на телефоні, повторю пізніше. ${queue.find((o) => o.stuck)?.stuck ?? ''}` : null);
}
/** Changes being sent now (stuck ones wait aside and do not count). */
export function busy() { return queue.some((o) => !o.stuck); }
export function isInflight(id: string) { return inflight === id; }
/** A change is being sent right now: TALKO's numbers read at this moment may or may not hold it yet. */
export function sending() { return inflight !== null; }
/** An entry is being added right now (TALKO's list may already show it while the phone still shows its own copy). */
export function sendingAdd() { return queue.some((o) => o.id === inflight && o.kind === 'add'); }
/** Takes a change out of the phone's queue for good (the user's choice, e.g. a stuck transfer entered by mistake). */
export function discard(id: string) { queue = queue.filter((o) => o.id !== id); save(); emit({ type: 'change' }); }
const RETRY_STUCK_MS = 15 * 60_000;
const tmpIdsOf = (o: Op): string[] => o.kind === 'add' ? [o.tmpId] : o.kind === 'category' ? [o.tmpCatId] : [];
/** The next change to send: stuck ones (and those that wait for a stuck one's id) are passed over. */
function nextOp(): Op | undefined {
  const blocked = new Set<string>();
  for (const o of queue) {
    if (o.stuck) { tmpIdsOf(o).forEach((t) => blocked.add(t)); continue; }
    const js = JSON.stringify(o);
    if ([...blocked].some((t) => js.includes(t))) { tmpIdsOf(o).forEach((t) => blocked.add(t)); continue; }
    return o;
  }
  return undefined;
}
/** Is an entry made on the phone still waiting in the queue? */
export const hasAdd = (tmpId: string) => queue.some((o) => o.kind === 'add' && o.tmpId === tmpId);
/** An entry shown on the phone whose «add» left the queue without reaching TALKO: send it again (first in line). */
export function readd(op: Extract<Op, { kind: 'add' }>) {
  if (hasAdd(op.tmpId) || realIdOf(op.tmpId) !== op.tmpId) return;
  if (!journal[op.tmpId]) { journal[op.tmpId] = { op }; saveJournal(); }
  queue = [{ ...op, readd: true }, ...queue]; save(); emit({ type: 'change' }); kick();
}
export function subscribe(fn: (e: SyncEvent) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

export function enqueue(op: Op) {
  // a sound for a new income / expense / transfer (Юрій, 13.12; chosen in Меню → Звуки)
  if (op.kind === 'add') play(op.body.type); else if (op.kind === 'transfer') play('transfer'); else if (op.kind === 'delete') play('delete');
  if ('txId' in op) op = { ...op, txId: realIdOf(op.txId) } as Op;
  if (op.kind === 'add') { journal[op.tmpId] = { op: JSON.parse(JSON.stringify(op)) }; saveJournal(); }
  if (op.kind === 'delete') journalEdit(op.txId, () => {}, true);
  if (op.kind === 'edit') { const b = op.body; journalEdit(op.txId, (a) => {
    if (b.description !== undefined) { a.body.description = b.description; a.item = { ...a.item, comment: b.description }; }
    if (b.date) { a.body.date = b.date; a.item = { ...a.item, localDate: b.date }; }
    if (b.categoryId) { a.body.categoryId = b.categoryId; a.item = { ...a.item, categoryName: (op as any).categoryName ?? a.item.categoryName }; }
    if (b.amount) { a.body.amount = b.amount; a.item = { ...a.item, amount: b.amount }; }
    if (b.time) a.item = { ...a.item, time: b.time };
  }); }
  // changing an entry that is not in TALKO yet: fold the change into its pending «add»
  if (op.kind === 'delete' || op.kind === 'edit') {
    const add = queue.find((o) => o.kind === 'add' && o.tmpId === op.txId && o.id !== inflight) as Extract<Op, { kind: 'add' }> | undefined;
    if (add && op.kind === 'delete') { queue = queue.filter((o) => o !== add && !('txId' in o && o.txId === op.txId)); save(); emit({ type: 'change' }); return; }
    if (add && op.kind === 'edit') {
      if (op.body.description !== undefined) { add.body.description = op.body.description; add.item = { ...add.item, comment: op.body.description }; }
      if (op.body.date) { add.body.date = op.body.date; add.item = { ...add.item, localDate: op.body.date }; }
      if (op.body.categoryId) { add.body.categoryId = op.body.categoryId; add.item = { ...add.item, categoryName: op.categoryName ?? add.item.categoryName }; }
      if (op.body.amount) { add.body.amount = op.body.amount; add.item = { ...add.item, amount: op.body.amount }; }
      if (op.body.time) {
        add.item = { ...add.item, time: op.body.time };
        const [y, mo, d] = (add.body.date || add.item.localDate).split('-').map(Number); const [h, mi] = op.body.time.split(':').map(Number);
        add.at = new Date(y, mo - 1, d, h, mi).toISOString();
      }
      save(); emit({ type: 'change' }); return;
    }
  }
  queue = [...queue, op]; save(); emit({ type: 'change' }); kick();
}

export function kick(delay = 0) {
  window.clearTimeout(timer);
  timer = window.setTimeout(run, delay);
}

async function send(op: Op): Promise<string | undefined> {
  switch (op.kind) {
    case 'add': {
      const r = await api('POST', '/talko/transactions', { ...op.body, categoryId: realIdOf(op.body.categoryId), autoConfirm: true, clientId: op.id, clientTime: op.at, retry: (op.tries ?? 0) > 0 || !!op.stuckAt || !!op.readd });
      if (r.status !== 'saved') throw new ApiError(422, 'Сервер не підтвердив запис');
      // without TALKO's id the entry is not archived yet: it stays on the phone and goes again
      if (!r.id) throw new ApiError(503, 'Сервер не повернув запис');
      return String(r.id);
    }
    case 'category': {
      const r = await api('POST', '/talko/categories', { ...op.body, parentId: op.body.parentId ? realIdOf(op.body.parentId) : null, clientId: op.id });
      if (!r.id) throw new ApiError(422, 'Сервер не повернув нову статтю');
      return String(r.id);
    }
    case 'catmove': {
      const r = await api('PATCH', '/talko/categories/' + encodeURIComponent(realIdOf(op.catId)), { ...(op.parentId !== undefined ? { parentId: op.parentId ? realIdOf(op.parentId) : null } : {}), ...(op.name ? { name: op.name } : {}), ...(op.archived !== undefined ? { archived: op.archived } : {}), autoConfirm: true, clientId: op.id });
      if (r.status !== 'saved') throw new ApiError(422, 'Сервер не підтвердив перенесення');
      return;
    }
    case 'catdel': {
      await api('DELETE', '/talko/categories/' + encodeURIComponent(realIdOf(op.catId)) + '?clientId=' + op.id + (op.moveTo ? '&moveTo=' + encodeURIComponent(realIdOf(op.moveTo)) : ''));
      return;
    }
    case 'filedel': await api('DELETE', '/talko/transactions/' + encodeURIComponent(op.txId) + '/files/' + op.fileId); return;
    case 'delete': await api('DELETE', '/talko/transactions/' + encodeURIComponent(op.txId) + '?clientId=' + op.id); return;
    case 'edit': await api('PATCH', '/talko/transactions/' + encodeURIComponent(op.txId), op.body.categoryId ? { ...op.body, categoryId: realIdOf(op.body.categoryId) } : op.body); return;
    case 'transfer': {
      const r = await api('POST', '/talko/transfers', { ...op.body, date: op.body.date ?? (() => { const d = new Date(op.at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })(), autoConfirm: true, clientId: op.id, retry: (op.tries ?? 0) > 0 || !!op.stuckAt });
      if (r.status !== 'saved') throw new ApiError(422, 'Не підтверджено: ' + (r.message || 'сервер не підтвердив переказ'));
      return;
    }
  }
}

async function run() {
  if (running) return;
  running = true;
  try {
    // stuck changes are offered to TALKO again after a while
    const now = Date.now();
    let woke = false;
    const all = wakeAll; wakeAll = false;
    queue = queue.map((o) => (o.stuck && (all || now - (o.stuckAt ?? 0) > RETRY_STUCK_MS) ? (woke = true, { ...o, stuck: undefined, stuckAt: undefined }) : o));
    if (woke) save();
    for (;;) {
      const op = nextOp();
      if (!op) break;
      const drop = () => { queue = queue.filter((o) => o !== op); };
      const replace = (n: Op) => { queue = queue.map((o) => (o === op ? n : o)); };
      // an edit/delete of an entry that is not in TALKO yet waits for it (the phone never refuses it)
      if ('txId' in op && op.txId.startsWith('tmp-')) {
        const real = realIdOf(op.txId);
        if (real !== op.txId) { replace({ ...op, txId: real } as Op); save(); continue; }
        replace({ ...op, stuck: 'чекає, поки збережеться сам запис', stuckAt: Date.now() } as Op); save(); emit({ type: 'change' }); continue;
      }
      inflight = op.id; emit({ type: 'change' });
      try {
        const realId = await send(op);
        drop();
        if (op.kind === 'category' && realId) {
          // the new category has its TALKO id now: everything waiting for it uses that id
          realIds[op.tmpCatId] = realId;
          try { localStorage.setItem('gok.realIds', JSON.stringify(Object.fromEntries(Object.entries(realIds).slice(-200)))); } catch { /* ignore */ }
        }
        if (op.kind === 'add' && realId) {
          // changes that waited for this entry go now
          queue = queue.map((o) => ('txId' in o && o.txId === op.tmpId ? { ...o, txId: realId, stuck: undefined, stuckAt: undefined } : o));
          realIds[op.tmpId] = realId;
          try { localStorage.setItem('gok.realIds', JSON.stringify(Object.fromEntries(Object.entries(realIds).slice(-200)))); } catch { /* ignore */ }
          journal[op.tmpId] = { op: JSON.parse(JSON.stringify({ ...op, stuck: undefined, stuckAt: undefined })), realId, doneAt: Date.now() }; saveJournal();
          window.clearTimeout(verifyTimer); verifyTimer = window.setTimeout(verify, 5000);
        }
        lastError = null; save(); inflight = null;
        emit({ type: 'done', op, realId });
        emit({ type: 'change' });
      } catch (e: any) {
        inflight = null;
        const status = e instanceof ApiError ? e.status : 0;
        if (status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 409 && status !== 429) {
          // TALKO rejected this change: it stays on the phone, marked, and is offered again later; the rest go on
          replace({ ...op, tries: (op.tries ?? 0) + 1, stuck: e.message || 'сервер не прийняв', stuckAt: Date.now() }); save(); lastError = null;
          emit({ type: 'failed', op, message: e.message || 'помилка' }); emit({ type: 'change' });
          continue;
        }
        op.tries = (op.tries ?? 0) + 1;
        if (op.tries >= 4 && status !== 401) {
          // keeps failing: put it aside so the changes after it are not held up
          replace({ ...op, stuck: e.message || 'немає зв’язку з сервером', stuckAt: Date.now() }); save(); emit({ type: 'change' });
          continue;
        }
        save();
        lastError = status === 401 ? 'Увійдіть знову, щоб синхронізувати' : 'Немає зв’язку з сервером — повторю';
        emit({ type: 'change' });
        if (status !== 401) kick([3, 8, 20, 45, 90][Math.min(op.tries - 1, 4)] * 1000);
        return;
      }
    }
  } finally { running = false; }
}

// opening the app, coming back to it or getting the connection back: changes put aside are tried again at once
let wakeAll = true;
const wake = () => { wakeAll = true; kick(); };
window.addEventListener('online', wake);
window.setInterval(() => { if (queue.some((o) => o.stuck)) kick(); }, RETRY_STUCK_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
// an entry in the journal that is neither in the queue nor confirmed (e.g. the app closed at a bad moment) goes back into the queue
for (const [tmpId, j] of Object.entries(journal)) if (!j.realId && !queue.some((o) => o.kind === 'add' && o.tmpId === tmpId) && realIdOf(tmpId) === tmpId) queue = [...queue, { ...j.op, id: uid(), readd: true }];
save();
kick(500);
window.setTimeout(mirror, 3000);
window.setTimeout(verify, 6000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') window.setTimeout(verify, 2000); });
