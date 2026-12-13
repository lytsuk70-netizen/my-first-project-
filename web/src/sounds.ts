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
export function setVolume(v: number) { try { localStorage.setItem(VKEY, String(v)); } catch { /* ignore */ } if (gain) gain.gain.value = v; }

// Instant playback (Юрій, 13.12: «звуки відстають»): the WAV files (web/scripts/gen-sounds.mjs, kept offline by sw.js)
// are decoded once into Web Audio buffers and started with no delay. iOS opens the audio on the first touch, so the
// context is resumed on any pointerdown. Until a buffer is ready the old <audio> way is used.
const ALL = new Set(Object.values(OPTIONS).flat().map((o) => o.id));
let ctx: AudioContext | null = null;
let gain: GainNode | null = null;
const bufs = new Map<string, AudioBuffer>();
const loading = new Set<string>();
function context() {
  if (ctx) return ctx;
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
  if (!AC) return null;
  try {
    // iOS: 'playback' = heard like the old <audio> way, also with the silent switch on (13.12: 'transient' was silent)
    const nav = navigator as any; if (nav.audioSession) nav.audioSession.type = 'playback';
    ctx = new AC({ latencyHint: 'interactive' }) as AudioContext;
    gain = ctx.createGain(); gain.gain.value = volume(); gain.connect(ctx.destination);
  } catch { ctx = null; }
  return ctx;
}
function load(id: string) {
  const c = context(); if (!c || bufs.has(id) || loading.has(id)) return;
  loading.add(id);
  fetch('/snd/' + id + '.wav').then((r) => r.arrayBuffer())
    .then((ab) => new Promise<AudioBuffer>((ok, bad) => c.decodeAudioData(ab, ok, bad)))
    .then((b) => { bufs.set(id, b); }).catch(() => { /* fallback below */ }).finally(() => loading.delete(id));
}
const tags = new Map<string, HTMLAudioElement>();
function fallback(id: string) {
  let a = tags.get(id); if (!a) { a = new Audio('/snd/' + id + '.wav'); a.preload = 'auto'; tags.set(id, a); }
  a.volume = volume(); a.currentTime = 0; a.play().catch(() => { /* no sound is no harm */ });
}
export function playId(id: string) {
  if (id === 'off' || !ALL.has(id) || volume() <= 0) return;
  try {
    const c = context(); const b = bufs.get(id);
    if (c && gain && b && unlocked && c.state === 'running') { const n = c.createBufferSource(); n.buffer = b; n.connect(gain); n.start(0); return; }
    if (c && c.state !== 'running') c.resume().catch(() => {});
    load(id); fallback(id);
  } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
/** Loads every sound and opens the audio on iOS; called on the first touches. */
let unlocked = false;
function warm() {
  const c = context(); if (!c) return;
  if (c.state !== 'running') c.resume().catch(() => {});
  // iOS opens Web Audio only when a sound is started inside a touch: a silent one-sample sound does it
  if (!unlocked) { try { const n = c.createBufferSource(); n.buffer = c.createBuffer(1, 1, 22050); n.connect(c.destination); n.start(0); unlocked = true; } catch { /* ignore */ } }
  for (const id of ALL) load(id);
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', warm, { capture: true, passive: true });
  window.addEventListener('touchend', warm, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); });
}
