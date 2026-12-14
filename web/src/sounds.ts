/**
 * Short sounds for a new income, expense and transfer (Юрій, 13.12): small WAV files, kept offline. The choice is kept on the phone (localStorage gok.sounds).
 */
export type SoundEvent = 'income' | 'expense' | 'transfer' | 'keys' | 'delete' | 'backspace' | 'comma';
export interface SoundOption { id: string; name: string }

export const OPTIONS: Record<SoundEvent, SoundOption[]> = {
  income: [{ id: 'coin', name: 'Монетка' }, { id: 'register', name: 'Каса' }, { id: 'arpeggio', name: 'Мелодія вгору' }],
  expense: [{ id: 'click', name: 'М’який клік' }, { id: 'drop', name: 'Спад' }, { id: 'wood', name: 'Тук-тук' }],
  transfer: [{ id: 'swoosh', name: 'Свуш' }, { id: 'pingpong', name: 'Туди-сюди' }, { id: 'bubble', name: 'Бульк' }],
  // calculator key click (Юрій, 13.12)
  // deleting an entry (Юрій, 13.12)
  delete: [{ id: 'swoosh', name: 'Свуш' }, { id: 'trash', name: 'Кошик' }, { id: 'crumple', name: 'Зім’ятий папір' }, { id: 'pop', name: 'Пуф' }],
  backspace: [{ id: 'erase', name: 'Стирання' }, { id: 'tick', name: 'Тихе клацання' }, { id: 'key', name: 'Механічна клавіша' }],
  comma: [{ id: 'dot', name: 'Крапка' }, { id: 'tick', name: 'Тихе клацання' }, { id: 'key', name: 'Механічна клавіша' }],
  keys: [{ id: 'tap', name: 'Клавіатура' }, { id: 'tick', name: 'Тихе клацання' }, { id: 'key', name: 'Механічна клавіша' }],
};
const DEFAULTS: Record<SoundEvent, string> = { income: 'coin', expense: 'click', transfer: 'swoosh', keys: 'tap', delete: 'swoosh', backspace: 'erase', comma: 'dot' };
const KEY = 'gok.sounds';

export function choice(): Record<SoundEvent, string> {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...DEFAULTS }; }
}
export function setChoice(ev: SoundEvent, id: string) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...choice(), [ev]: id })); } catch { /* ignore */ }
}
// Юрій 13.12: «Свуш» on deleting too (once, over an earlier pick)
try { if (typeof localStorage !== 'undefined' && !localStorage.getItem('gok.sounds.del1')) { setChoice('delete', 'swoosh'); localStorage.setItem('gok.sounds.del1', '1'); } } catch { /* ignore */ }

// Volume 0..1 (slider in «🔈 Звуки»), kept on the phone.
const VKEY = 'gok.sounds.vol';
export function volume(): number { const v = Number(localStorage.getItem(VKEY) ?? '0.8'); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.8; }
export function setVolume(v: number) { try { localStorage.setItem(VKEY, String(v)); } catch { /* ignore */ } rebuildAll(); }

// Playback (14.12): iPhone only played the <audio> way for Юрій — Web Audio stayed silent twice. iOS ignores
// <audio>.volume, so the volume is built into the sound itself: each WAV is scaled in memory and played from a blob URL.
// A few ready copies per sound, started on the touch itself, keep it immediate and let fast typing click every time.
const ALL = new Set(Object.values(OPTIONS).flat().map((o) => o.id));
const POOL = 3;
const raw = new Map<string, ArrayBuffer>();
const loading = new Set<string>();
const pools = new Map<string, { els: HTMLAudioElement[]; url: string; next: number }>();
function load(id: string) {
  if (raw.has(id) || loading.has(id)) return;
  loading.add(id);
  fetch('/snd/' + id + '.wav').then((r) => r.arrayBuffer()).then((ab) => { raw.set(id, ab); build(id); })
    .catch(() => { /* the plain file is used meanwhile */ }).finally(() => loading.delete(id));
}
function build(id: string) {
  const ab = raw.get(id); if (!ab) return;
  const v = volume();
  const copy = ab.slice(0);
  const pcm = new Int16Array(copy, 44, Math.floor((copy.byteLength - 44) / 2));
  if (v < 0.999) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * v);
  const url = URL.createObjectURL(new Blob([copy], { type: 'audio/wav' }));
  const old = pools.get(id); if (old) URL.revokeObjectURL(old.url);
  pools.set(id, { url, next: 0, els: Array.from({ length: POOL }, () => { const a = new Audio(url); a.preload = 'auto'; a.load(); return a; }) });
}
function rebuildAll() { for (const id of raw.keys()) build(id); }
export function playId(id: string) {
  if (id === 'off' || !ALL.has(id) || volume() <= 0) return;
  try {
    const p = pools.get(id);
    if (p) { const a = p.els[p.next]; p.next = (p.next + 1) % p.els.length; a.currentTime = 0; a.play().catch(() => { /* no sound is no harm */ }); return; }
    load(id);
    const a = new Audio('/snd/' + id + '.wav'); a.play().catch(() => {});
  } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
/** Loads every sound ahead (first touch and shortly after start). */
function warm() { for (const id of ALL) load(id); }
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', warm, { capture: true, passive: true, once: true });
  window.setTimeout(warm, 1500);
}
