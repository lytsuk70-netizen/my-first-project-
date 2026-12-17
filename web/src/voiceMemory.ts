/**
 * What voice input has learned from Юрій's corrections (server/src/engine/voiceLearn.ts does the thinking).
 * Kept on the phone (works offline) and copied to the server, so a reinstall or a new phone keeps it,
 * and it goes into the Google Drive backup.
 */
import { api } from './api';
import { learn, type Learned } from '../../server/src/engine/voiceLearn';
import type { ParseAccount, ParseCategory } from '../../server/src/engine/parser';

const KEY = 'gok.voicelearn';
let mem: Learned = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } })();
let pushTimer: number | undefined;

export const learned = () => mem;

function store(next: Learned, push = true) {
  mem = next;
  try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch { /* storage full: keep in memory */ }
  if (!push) return;
  window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => { api('PUT', '/talko/voice-learn', { data: mem }).catch(() => { /* offline: the next change or start sends it */ }); }, 2000);
}

/** Phone and server copies are merged: for each remembered phrase the newer one wins. */
export function syncFromServer() {
  api('GET', '/talko/voice-learn').then((r: any) => {
    const srv: Learned = r?.data ?? {};
    const merged: Learned = { ...srv };
    for (const [k, v] of Object.entries(mem)) if (!merged[k] || merged[k].at < v.at) merged[k] = v;
    const changed = JSON.stringify(merged) !== JSON.stringify(srv);
    store(merged, changed);
  }).catch(() => { /* offline: the phone copy is used */ });
}

// the last dictated phrase, waiting to see what is finally saved from it
let pending: null | { phrase: string; parsed: { accountId: string | null; categoryId: string | null; amount: string | null }; at: number } = null;

export function dictated(phrase: string, parsed: { accountId: string | null; categoryId: string | null; amount: string | null }) {
  pending = { phrase, parsed, at: Date.now() };
}

/** Called when an entry is saved: if it came from the last dictation, the corrections are learned. */
export function settle(final: { amount: string; accountId: string; categoryId: string; comment: string }, accounts: ParseAccount[], categories: ParseCategory[]) {
  const p = pending;
  pending = null;
  if (!p || Date.now() - p.at > 15 * 60_000) return;
  const whole = (s: string | null) => String(s ?? '').replace(',', '.').split('.')[0];
  if (p.parsed.amount && whole(p.parsed.amount) !== whole(final.amount)) return; // another entry, not the dictated one
  const next = learn(mem, { phrase: p.phrase, parsed: p.parsed, final }, accounts, categories, { lang: 'uk' });
  if (next !== mem) store(next);
}
