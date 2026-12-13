/**
 * Short sounds for a new income, expense and transfer (Юрій, 13.12). Made by the phone itself (Web Audio),
 * so they work offline and need no files. The choice is kept on the phone (localStorage gok.sounds).
 */
export type SoundEvent = 'income' | 'expense' | 'transfer';
export interface SoundOption { id: string; name: string }

export const OPTIONS: Record<SoundEvent, SoundOption[]> = {
  income: [{ id: 'coin', name: 'Монетка' }, { id: 'register', name: 'Каса' }, { id: 'arpeggio', name: 'Мелодія вгору' }],
  expense: [{ id: 'click', name: 'М’який клік' }, { id: 'drop', name: 'Спад' }, { id: 'wood', name: 'Тук' }],
  transfer: [{ id: 'swoosh', name: 'Свуш' }, { id: 'pingpong', name: 'Туди-сюди' }, { id: 'bubble', name: 'Бульк' }],
};
const DEFAULTS: Record<SoundEvent, string> = { income: 'coin', expense: 'click', transfer: 'swoosh' };
const KEY = 'gok.sounds';

export function choice(): Record<SoundEvent, string> {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...DEFAULTS }; }
}
export function setChoice(ev: SoundEvent, id: string) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...choice(), [ev]: id })); } catch { /* ignore */ }
}

let ctx: AudioContext | null = null;
function ac(): AudioContext | null {
  try {
    if (!ctx) { const C = (window as any).AudioContext ?? (window as any).webkitAudioContext; if (!C) return null; ctx = new C(); }
    if (ctx!.state === 'suspended') ctx!.resume().catch(() => {});
    return ctx;
  } catch { return null; }
}
// iOS lets a page make sound only after a touch: the first touch unlocks it
if (typeof window !== 'undefined') {
  const unlock = () => { const c = ac(); if (c) { const b = c.createBuffer(1, 1, 22050); const s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0); } window.removeEventListener('touchend', unlock); window.removeEventListener('click', unlock); };
  window.addEventListener('touchend', unlock); window.addEventListener('click', unlock);
}

function tone(c: AudioContext, t0: number, f0: number, f1: number, dur: number, type: OscillatorType, vol: number) {
  const o = c.createOscillator(); const g = c.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t0); if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(c.destination); o.start(t0); o.stop(t0 + dur + 0.02);
}
function noise(c: AudioContext, t0: number, dur: number, f0: number, f1: number, vol: number) {
  const n = c.createBuffer(1, Math.ceil(c.sampleRate * dur), c.sampleRate); const d = n.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const s = c.createBufferSource(); s.buffer = n;
  const f = c.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.2; f.frequency.setValueAtTime(f0, t0); f.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
  const g = c.createGain(); g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + dur * 0.4); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  s.connect(f).connect(g).connect(c.destination); s.start(t0); s.stop(t0 + dur + 0.02);
}

const SOUNDS: Record<string, (c: AudioContext, t: number) => void> = {
  // income: bright, going up
  coin: (c, t) => { tone(c, t, 1318, 1318, 0.09, 'sine', 0.35); tone(c, t + 0.08, 1976, 1976, 0.35, 'sine', 0.3); },
  register: (c, t) => { noise(c, t, 0.05, 3000, 2500, 0.25); tone(c, t + 0.05, 2093, 2093, 0.5, 'triangle', 0.25); tone(c, t + 0.05, 2637, 2637, 0.4, 'sine', 0.12); },
  arpeggio: (c, t) => { [523, 659, 784, 1046].forEach((f, i) => tone(c, t + i * 0.07, f, f, 0.22, 'triangle', 0.28)); },
  // expense: soft, going down
  click: (c, t) => { tone(c, t, 520, 360, 0.09, 'triangle', 0.35); },
  drop: (c, t) => { tone(c, t, 784, 392, 0.28, 'sine', 0.3); },
  wood: (c, t) => { tone(c, t, 240, 180, 0.07, 'square', 0.12); noise(c, t, 0.04, 1200, 800, 0.15); },
  // transfer: movement from one place to another
  swoosh: (c, t) => { noise(c, t, 0.32, 400, 3500, 0.35); },
  pingpong: (c, t) => { tone(c, t, 659, 659, 0.1, 'sine', 0.3); tone(c, t + 0.11, 988, 988, 0.1, 'sine', 0.3); tone(c, t + 0.22, 659, 659, 0.16, 'sine', 0.25); },
  bubble: (c, t) => { tone(c, t, 500, 1100, 0.12, 'sine', 0.35); tone(c, t + 0.1, 700, 1400, 0.1, 'sine', 0.2); },
};

export function playId(id: string) {
  if (id === 'off') return;
  const c = ac(); const f = SOUNDS[id];
  if (c && f) try { f(c, c.currentTime + 0.01); } catch { /* no sound is no harm */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
