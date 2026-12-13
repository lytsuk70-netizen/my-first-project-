/**
 * Short sounds for a new income, expense and transfer (Юрій, 13.12): small WAV files, kept offline. The choice is kept on the phone (localStorage gok.sounds).
 */
export type SoundEvent = 'income' | 'expense' | 'transfer';
export interface SoundOption { id: string; name: string }

export const OPTIONS: Record<SoundEvent, SoundOption[]> = {
  income: [{ id: 'coin', name: 'Монетка' }, { id: 'register', name: 'Каса' }, { id: 'arpeggio', name: 'Мелодія вгору' }],
  expense: [{ id: 'click', name: 'М’який клік' }, { id: 'drop', name: 'Спад' }, { id: 'wood', name: 'Тук-тук' }],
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

// short WAV files (web/scripts/gen-sounds.mjs): iOS plays <audio> reliably, also in silent mode; kept offline by sw.js
const cache = new Map<string, HTMLAudioElement>();
function audio(id: string) {
  let a = cache.get(id);
  if (!a) { a = new Audio('/snd/' + id + '.wav'); a.preload = 'auto'; cache.set(id, a); }
  return a;
}
export function playId(id: string) {
  if (id === 'off' || !OPTIONS.income.concat(OPTIONS.expense, OPTIONS.transfer).some((o) => o.id === id)) return;
  try { const a = audio(id); a.currentTime = 0; a.play().catch(() => { /* no sound is no harm */ }); } catch { /* ignore */ }
}
export function play(ev: SoundEvent) { playId(choice()[ev]); }
// the chosen ones are loaded ahead, so the first sound is not late
if (typeof window !== 'undefined') window.setTimeout(() => { for (const id of Object.values(choice())) if (id !== 'off') audio(id); }, 2000);
