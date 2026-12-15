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
const POOL = 4;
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
  // each copy is rewound as soon as it ends, so a touch only says «play» — no seeking at the moment of the touch
  pools.set(id, { url, next: 0, els: Array.from({ length: POOL }, () => {
    const a = new Audio(url); a.preload = 'auto';
    a.addEventListener('ended', () => { try { a.currentTime = 0; } catch { /* ignore */ } });
    a.load(); return a;
  }) });
  if (fast()) decode(id, copy.slice(0));
}
function rebuildAll() { bufs.clear(); for (const id of raw.keys()) build(id); }

// ⚡ «Миттєвий звук» (a switch in «🔈 Звуки»): Web Audio starts with no delay at all, but on some iPhones it is
// silent (it was for Юрій on 13.12) — so it is his choice, and the <audio> way stays the default.
const FKEY = 'gok.sounds.fast';
export function fast() { try { return localStorage.getItem(FKEY) === '1'; } catch { return false; } }
export function setFast(on: boolean) { try { localStorage.setItem(FKEY, on ? '1' : '0'); } catch { /* ignore */ } if (on) { context(); rebuildAll(); } }
let ctx: AudioContext | null = null;
let unlocked = false;
const bufs = new Map<string, AudioBuffer>();
function context() {
  if (ctx) return ctx;
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext; if (!AC) return null;
  try { const nav = navigator as any; if (nav.audioSession) nav.audioSession.type = 'playback'; ctx = new AC({ latencyHint: 'interactive' }) as AudioContext; } catch { ctx = null; }
  return ctx;
}
function decode(id: string, ab: ArrayBuffer) {
  const c = context(); if (!c) return;
  new Promise<AudioBuffer>((ok, bad) => c.decodeAudioData(ab, ok, bad)).then((b) => bufs.set(id, b)).catch(() => { /* <audio> is used */ });
}
function unlock() {
  const c = context(); if (!c) return;
  if (c.state !== 'running') c.resume().catch(() => {});
  if (!unlocked) { try { const n = c.createBufferSource(); n.buffer = c.createBuffer(1, 1, 22050); n.connect(c.destination); n.start(0); unlocked = true; } catch { /* ignore */ } }
}

export function playId(id: string) {
  if (id === 'off' || !ALL.has(id) || volume() <= 0) return;
  try {
    if (fast()) {
      unlock();
      const b = bufs.get(id);
      if (ctx && b && unlocked && ctx.state === 'running') { const n = ctx.createBufferSource(); n.buffer = b; n.connect(ctx.destination); n.start(0); return; }
    }
    const p = pools.get(id);
    if (p) {
      // a copy that is not sounding right now (fast typing takes the next one)
      let a = p.els[p.next];
      for (let i = 0; i < p.els.length; i++) { const c = p.els[(p.next + i) % p.els.length]; if (c.paused || c.ended) { a = c; p.next = (p.next + i + 1) % p.els.length; break; } }
      if (!a.paused || a.currentTime > 0) { try { a.currentTime = 0; } catch { /* ignore */ } }
      a.play().catch(() => { /* no sound is no harm */ });
      return;
    }
    load(id);
    const a = new Audio('/snd/' + id + '.wav'); a.play().catch(() => {});
  } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
/** Loads every sound ahead (first touch and shortly after start). */
function warm() { if (fast()) unlock(); for (const id of ALL) load(id); }
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', warm, { capture: true, passive: true });
  window.addEventListener('touchend', () => { if (fast()) unlock(); }, { capture: true, passive: true });
  window.setTimeout(warm, 1500);
}

/** The phone's own number keyboard (exchange window, amount fields…): same key sounds as the app keypad (Юрій, 15.12). */
let typingHooked = false;
export function hookTyping() {
  if (typingHooked || typeof document === 'undefined') return;
  typingHooked = true;
  document.addEventListener('beforeinput', (e) => {
    const t = e.target as HTMLElement | null;
    if (!(t instanceof HTMLInputElement)) return;
    const mode = (t.getAttribute('inputmode') || '').toLowerCase();
    if (mode !== 'decimal' && mode !== 'numeric' && t.type !== 'number') return;
    const ie = e as InputEvent;
    if (ie.inputType.startsWith('delete')) play('backspace');
    else if (/[,.]/.test(ie.data ?? '')) play('comma');
    else if (ie.data) play('keys');
  }, true);
}
