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
  if (typeof window !== 'undefined' && id !== 'off') setTimeout(() => { load(id); rebuildAll(); }, 0);
}
// Юрій 13.12: «Свуш» on deleting too (once, over an earlier pick)
try { if (typeof localStorage !== 'undefined' && !localStorage.getItem('gok.sounds.del1')) { setChoice('delete', 'swoosh'); localStorage.setItem('gok.sounds.del1', '1'); } } catch { /* ignore */ }

// Volume 0..1 (slider in «🔈 Звуки»), kept on the phone.
const VKEY = 'gok.sounds.vol';
export function volume(): number { const v = Number(localStorage.getItem(VKEY) ?? '0.8'); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.8; }
export function setVolume(v: number) { try { localStorage.setItem(VKEY, String(v)); } catch { /* ignore */ } volChanged(); }
// Each kind of sound has its own volume too (Юрій 19.12: «по кожному … окремо»), on top of the overall one.
const EVKEY = 'gok.sounds.evvol';
function evVols(): Partial<Record<SoundEvent, number>> { try { return JSON.parse(localStorage.getItem(EVKEY) ?? '{}'); } catch { return {}; } }
export function eventVolume(ev: SoundEvent): number { const v = Number(evVols()[ev] ?? 1); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1; }
export function setEventVolume(ev: SoundEvent, v: number) { try { localStorage.setItem(EVKEY, JSON.stringify({ ...evVols(), [ev]: v })); } catch { /* ignore */ } volChanged(); }
/** The loudness a kind of sound actually plays at. */
export function effVolume(ev: SoundEvent) { return Math.round(volume() * eventVolume(ev) * 100) / 100; }
function volChanged() { for (const u of oneOff.values()) URL.revokeObjectURL(u); oneOff.clear(); rebuildAll(); }
const pkey = (id: string, v: number) => id + '|' + v.toFixed(2);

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
  fetch('/snd/' + id + '.wav').then((r) => r.arrayBuffer()).then((ab) => { raw.set(id, ab); for (const [k, x] of chosen()) if (x.id === id) build(id, x.v, k); if (fast()) decode(id, ab.slice(0)); })
    .catch(() => { /* the plain file is used meanwhile */ }).finally(() => loading.delete(id));
}
function build(id: string, v: number, key = pkey(id, v)) {
  const ab = raw.get(id); if (!ab) return;
  const copy = ab.slice(0);
  const pcm = new Int16Array(copy, 44, Math.floor((copy.byteLength - 44) / 2));
  if (v < 0.999) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * v);
  const url = URL.createObjectURL(new Blob([copy], { type: 'audio/wav' }));
  const old = pools.get(key); if (old) URL.revokeObjectURL(old.url);
  // each copy is rewound as soon as it ends, so a touch only says «play» — no seeking at the moment of the touch
  pools.set(key, { url, next: 0, els: Array.from({ length: POOL }, () => {
    const a = new Audio(url); a.preload = 'auto';
    a.addEventListener('ended', () => { try { a.currentTime = 0; } catch { /* ignore */ } });
    a.load(); return a;
  }) });
}
function rebuildAll() {
  const want = chosen();
  for (const k of [...pools.keys()]) if (!want.has(k)) drop(k);
  for (const [k, x] of want) if (!pools.has(k) && raw.has(x.id)) build(x.id, x.v, k);
  if (fast()) for (const [id, ab] of raw) if (!bufs.has(id)) decode(id, ab.slice(0));
}
/** Only the sounds in use keep ready players: iPhone allows few media players at once, and 80 of them made sounds late or silent (15.12). */
function chosen() {
  const m = new Map<string, { id: string; v: number }>(); const c = choice();
  for (const ev of Object.keys(c) as SoundEvent[]) { const id = c[ev]; if (id === 'off' || !ALL.has(id)) continue; const v = effVolume(ev); if (v > 0) m.set(pkey(id, v), { id, v }); }
  return m;
}
function chosenIds() { return new Set([...chosen().values()].map((x) => x.id)); }
function drop(key: string) { const p = pools.get(key); if (!p) return; for (const a of p.els) { try { a.pause(); a.removeAttribute('src'); a.load(); } catch { /* ignore */ } } URL.revokeObjectURL(p.url); pools.delete(key); }

// ⚡ «Миттєвий звук» (a switch in «🔈 Звуки»): Web Audio starts with no delay at all, but on some iPhones it is
// silent (it was for Юрій on 13.12) — so it is his choice, and the <audio> way stays the default.
// 15.12: on by default now — <audio> on iPhone always lags behind the touch (Юрій: «звук постійно відстає»). Web Audio was
// silent for him because iPhone mutes it with the silent switch; a silent looping <audio> (below) lifts that.
const FKEY = 'gok.sounds.fast2';
export function fast() { try { return localStorage.getItem(FKEY) !== '0'; } catch { return true; } }
export function setFast(on: boolean) { try { localStorage.setItem(FKEY, on ? '1' : '0'); } catch { /* ignore */ } if (on) { unlock(); rebuildAll(); } else sleepAudio(); }
let ctx: AudioContext | null = null;
let unlocked = false;
const bufs = new Map<string, AudioBuffer>();
function context() {
  if (ctx) return ctx;
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext; if (!AC) return null;
  try { setAmbient(); ctx = new AC({ latencyHint: 'interactive' }) as AudioContext; } catch { ctx = null; }
  return ctx;
}
function decode(id: string, ab: ArrayBuffer) {
  const c = context(); if (!c) return;
  new Promise<AudioBuffer>((ok, bad) => c.decodeAudioData(ab, ok, bad)).then((b) => bufs.set(id, b)).catch(() => { /* <audio> is used */ });
}
function unlock() {
  const c = context(); if (!c) return;
  keepAlive();
  if (c.state !== 'running') c.resume().catch(() => {});
  if (!unlocked) { try { const n = c.createBufferSource(); n.buffer = c.createBuffer(1, 1, 22050); n.connect(c.destination); n.start(0); unlocked = true; } catch { /* ignore */ } }
}
// A silent sound looping in an <audio> while the app is on screen makes iPhone treat the page as «playback»: Web Audio then
// sounds even with the silent switch on, and the audio hardware stays awake, so a touch is heard at once.
let silent: HTMLAudioElement | null = null;
function silentWav() {
  const n = 4000, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
  const w = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
// 20.12 Юрій: YouTube and other apps went quiet while «Гроші ОК» was open — the «playback» session and this silent loop
// took the sound over. Now the page is «ambient»: its clicks mix with other apps' sound and never stop it, so no loop.
function keepAlive() { setAmbient(); }
let ambientSet = false;
/** Dictation needs the microphone: an 'ambient' audio session cannot record (23.12 «погано працює мікрофон»). While the
 *  mic is on the session is 'play-and-record'; afterwards back to 'ambient' so YouTube & co. keep their sound. */
export function micSession(on: boolean) {
  try { const nav = navigator as any; if (!nav.audioSession) return; nav.audioSession.type = on ? 'play-and-record' : 'ambient'; ambientSet = !on; } catch { /* ignore */ }
}
function setAmbient() { if (ambientSet) return true; try { const nav = navigator as any; if (nav.audioSession) { if (nav.audioSession.type !== 'ambient') nav.audioSession.type = 'ambient'; ambientSet = true; return true; } } catch { /* ignore */ } return false; }
setAmbient();
function sleepAudio() { try { silent?.pause(); } catch { /* ignore */ } }

export function playId(id: string, v = volume()) {
  v = Math.round(v * 100) / 100;
  if (id === 'off' || !ALL.has(id) || v <= 0) return;
  try {
    if (fast()) {
      unlock();
      const b = bufs.get(id);
      if (ctx && b && unlocked && ctx.state === 'running') {
        const n = ctx.createBufferSource(); n.buffer = b;
        if (v < 0.999) { const g = ctx.createGain(); g.gain.value = v; n.connect(g); g.connect(ctx.destination); } else n.connect(ctx.destination);
        n.start(0); return;
      }
    }
    const p = pools.get(pkey(id, v));
    if (p) {
      // a copy that is not sounding right now (fast typing takes the next one)
      let a = p.els[p.next];
      for (let i = 0; i < p.els.length; i++) { const c = p.els[(p.next + i) % p.els.length]; if (c.paused || c.ended) { a = c; p.next = (p.next + i + 1) % p.els.length; break; } }
      if (!a.paused || a.currentTime > 0) { try { a.currentTime = 0; } catch { /* ignore */ } }
      // iPhone sometimes drops its players (after the app was in the background): a refused play rebuilds them
      a.play().catch(() => { stale = true; });
      return;
    }
    load(id);
    const once = new Audio(raw.has(id) ? oneOffUrl(id, v) : '/snd/' + id + '.wav'); once.play().catch(() => {});
  } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev], effVolume(ev)); }
const oneOff = new Map<string, string>();
function oneOffUrl(id: string, v: number) {
  const k = pkey(id, v); let u = oneOff.get(k); if (u) return u;
  const ab = raw.get(id)!.slice(0); const pcm = new Int16Array(ab, 44, Math.floor((ab.byteLength - 44) / 2));
  if (v < 0.999) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * v);
  u = URL.createObjectURL(new Blob([ab], { type: 'audio/wav' })); oneOff.set(k, u); return u;
}
let stale = false;
/** Fresh players for the sounds in use: at start, after a refused play, and every time the app comes back to the screen. */
function refresh() { stale = false; for (const [k, x] of chosen()) { if (raw.has(x.id)) build(x.id, x.v, k); else load(x.id); } }
/** Loads the sounds in use right away (from the phone's offline copy), not on the first touch. */
function warm() { if (fast()) unlock(); if (stale) refresh(); for (const id of chosenIds()) load(id); }
if (typeof window !== 'undefined') {
  warm();
  window.addEventListener('pointerdown', warm, { capture: true, passive: true });
  window.addEventListener('touchend', () => { if (fast()) unlock(); }, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); else sleepAudio(); });
  window.addEventListener('click', () => { if (fast()) unlock(); }, { capture: true, passive: true });
  window.addEventListener('pageshow', () => refresh());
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
