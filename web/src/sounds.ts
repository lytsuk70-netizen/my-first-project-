/**
 * Short sounds for a new income, expense and transfer (Юрій, 13.12): small WAV files, kept offline. The choice is kept on the phone (localStorage gok.sounds).
 */
export type SoundEvent = 'income' | 'expense' | 'transfer' | 'keys';
export interface SoundOption { id: string; name: string }

export const OPTIONS: Record<SoundEvent, SoundOption[]> = {
  income: [{ id: 'coin', name: 'Монетка' }, { id: 'register', name: 'Каса' }, { id: 'arpeggio', name: 'Мелодія вгору' }],
  expense: [{ id: 'click', name: 'М’який клік' }, { id: 'drop', name: 'Спад' }, { id: 'wood', name: 'Тук-тук' }],
  transfer: [{ id: 'swoosh', name: 'Свуш' }, { id: 'pingpong', name: 'Туди-сюди' }, { id: 'bubble', name: 'Бульк' }],
  // calculator key click (Юрій, 13.12)
  keys: [{ id: 'tap', name: 'Клавіатура' }, { id: 'tick', name: 'Тихе клацання' }, { id: 'key', name: 'Механічна клавіша' }],
};
const DEFAULTS: Record<SoundEvent, string> = { income: 'coin', expense: 'click', transfer: 'swoosh', keys: 'tap' };
const KEY = 'gok.sounds';

export function choice(): Record<SoundEvent, string> {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...DEFAULTS }; }
}
export function setChoice(ev: SoundEvent, id: string) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...choice(), [ev]: id })); } catch { /* ignore */ }
}

// short WAV files (web/scripts/gen-sounds.mjs): iOS plays <audio> reliably, also in silent mode; kept offline by sw.js
// a few copies of each sound, so fast typing on the keypad clicks on every press instead of cutting the last click off
const POOL = 3;
const cache = new Map<string, HTMLAudioElement[]>();
const turn = new Map<string, number>();
function audio(id: string) {
  let l = cache.get(id);
  if (!l) { l = Array.from({ length: POOL }, () => { const a = new Audio('/snd/' + id + '.wav'); a.preload = 'auto'; return a; }); cache.set(id, l); }
  const i = ((turn.get(id) ?? -1) + 1) % POOL; turn.set(id, i);
  return l[i];
}
const ALL = new Set(Object.values(OPTIONS).flat().map((o) => o.id));
export function playId(id: string) {
  if (id === 'off' || !ALL.has(id)) return;
  try { const a = audio(id); a.currentTime = 0; a.play().catch(() => { /* no sound is no harm */ }); } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
// the chosen ones are loaded ahead, so the first sound is not late
if (typeof window !== 'undefined') window.setTimeout(() => { for (const id of Object.values(choice())) if (id !== 'off') audio(id); }, 2000);
